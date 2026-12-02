//! Allowlisted assistant operations. Interactive commands and file picking are not model tools.
use super::{downloads::AssetExpectation, local_tasks::Diagnostic, models::Project, network, Core};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

const ROWS: usize = 12;
const INVALID: &str = "模型给出的操作或参数不在追新支持的范围内。";
const STALE: &str = "该项目或发行附件已变化，请重新查询后再试。";

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Permission {
    ReadOnly,
    #[default]
    Confirm,
    Full,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "tool", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Tool {
    SearchLibrary { query: String, updates_only: bool, offset: Option<usize> },
    ListAssets { project_id: uuid::Uuid, offset: Option<usize> },
    LocalDiagnostic { task: Diagnostic },
    CheckUpdates { target: String },
    Subscribe { repository: String },
    MarkRead { project_id: uuid::Uuid, tag: String },
    DownloadAsset { project_id: uuid::Uuid, tag: String, asset_id: String },
}

#[derive(Clone, Serialize)]
pub(crate) struct Operation {
    pub title: String,
    pub detail: String,
}

pub(crate) struct Prepared {
    pub operation: Operation,
    command: Command,
}

enum Command {
    Search { query: String, updates: bool, offset: usize },
    Assets { id: String, offset: usize },
    LocalDiagnostic(Diagnostic),
    Check { id: Option<String> },
    Subscribe { repository: String },
    Read { id: String, tag: String },
    Download { id: String, asset: AssetExpectation },
}

pub(crate) fn descriptions(permission: Permission, local_diagnostics: bool) -> Vec<Value> {
    fn schema(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
        json!({"type":"function","function":{"name":name,"description":description,
            "parameters":{"type":"object","properties":properties,"required":required,"additionalProperties":false}}})
    }
    let string = json!({"type":"string"});
    let id = json!({"type":"string","description":"查询资源时得到的项目 ID"});
    let offset = json!({"type":"integer","minimum":0,"maximum":100000,"description":"读取下一页时用返回的 nextOffset"});
    let mut tools = vec![
        schema("search_library", "查找已保存的软件或文件版本。按名称、备注名或 owner/repo 筛选；空关键词查看全库；updates_only 只看可更新项。", json!({"query":string,"updates_only":{"type":"boolean"},"offset":offset}), &["query", "updates_only"]),
        schema("list_assets", "列出该项目当前已保存的发行附件，以及可下载状态和最近下载记录。", json!({"project_id":id,"offset":offset}), &["project_id"]),
    ];
    if permission != Permission::ReadOnly {
        tools.extend([
            schema("check_updates", "联网检查上游版本，不自动下载。只有明确要求检查全部项目时才用 all，否则用查询得到的项目 ID。", json!({"target":{"type":"string","description":"项目 ID，或明确要求时使用 all"}}), &["target"]),
            schema("subscribe", "按正式版软件订阅用户明确指定的公开 GitHub 仓库。", json!({"repository":string}), &["repository"]),
            schema("mark_read", "仅将指定项目的这一版标为已读；不关闭更新提醒。", json!({"project_id":id,"tag":string}), &["project_id", "tag"]),
            schema("download_asset", "将用户选定的官方附件加入追新内置下载队列。只用 list_assets 返回的 ID 和版本；候选不唯一时先询问。只下载，不安装。", json!({"project_id":id,"tag":string,"asset_id":string}), &["project_id", "tag", "asset_id"]),
        ]);
    }
    if permission == Permission::Full && local_diagnostics {
        tools.push(schema("local_diagnostic", "运行一项已授权的本机只读诊断，返回系统事实。只能从下列任务选择。", json!({"task":{"type":"string","enum":["powershell_version","windows_version","system_disk_space"]}}), &["task"]));
    }
    tools
}

impl Tool {
    pub(crate) fn parse(name: &str, arguments: &str) -> Result<Self, String> {
        if arguments.len() > 2048 || !matches!(name, "search_library" | "list_assets" | "local_diagnostic" | "check_updates" | "subscribe" | "mark_read" | "download_asset") {
            return Err(INVALID.into());
        }
        let inner = arguments.trim().strip_prefix('{').and_then(|s| s.strip_suffix('}')).ok_or(INVALID)?.trim();
        // Inject the known tool name into the top-level typed object. Serde rejects duplicate fields.
        let input = if inner.is_empty() { format!(r#"{{"tool":"{name}"}}"#) } else { format!(r#"{{"tool":"{name}",{inner}}}"#) };
        serde_json::from_str(&input).map_err(|_| INVALID.into())
    }

    pub(crate) fn writes(&self) -> bool {
        !matches!(self, Self::SearchLibrary { .. } | Self::ListAssets { .. } | Self::LocalDiagnostic { .. })
    }

    pub(crate) fn is_local_diagnostic(&self) -> bool { matches!(self, Self::LocalDiagnostic { .. }) }

    pub(crate) fn prepare(self, core: &Core) -> Result<Prepared, String> {
        fn new(title: impl Into<String>, detail: impl Into<String>, command: Command) -> Prepared {
            Prepared { operation: Operation { title: title.into(), detail: detail.into() }, command }
        }
        match self {
            Self::SearchLibrary { query, updates_only, offset } => {
                let query = text(&query, 240, true)?.to_owned();
                let title = if query.is_empty() { "查询资源库".into() } else { format!("查找 {query}") };
                Ok(new(title, "读取追新中保存的版本与状态。", Command::Search { query, updates: updates_only, offset: page_start(offset)? }))
            }
            Self::ListAssets { project_id, offset } => {
                let project = core.store.project(&project_id.to_string())?;
                Ok(new(format!("查看 {} 的发行附件", name(&project)), "读取已保存的发行与下载状态。", Command::Assets { id: project.id, offset: page_start(offset)? }))
            }
            Self::LocalDiagnostic { task } => Ok(new(task.title(), "运行已预授权的固定只读诊断。", Command::LocalDiagnostic(task))),
            Self::CheckUpdates { target } => {
                let (id, title) = if target == "all" { (None, "检查全部更新".into()) } else {
                    let id = uuid::Uuid::parse_str(&target).map_err(|_| INVALID)?.to_string();
                    let project = core.store.project(&id)?;
                    if project.owner.is_empty() || project.updates_muted { return Err("该项目未订阅上游，或已关闭更新检查。".into()); }
                    (Some(id), format!("检查 {} 的更新", name(&project)))
                };
                Ok(new(title, "向 GitHub 检查所选项目，不自动下载或安装。", Command::Check { id }))
            }
            Self::Subscribe { repository } => {
                let (owner, repo) = network::repository(text(&repository, 240, false)?)?;
                let repository = format!("{owner}/{repo}");
                Ok(new(format!("订阅 {repository}"), "将公开仓库按「软件 · 正式版」加入资源库。", Command::Subscribe { repository }))
            }
            Self::MarkRead { project_id, tag } => {
                text(&tag, 256, false)?;
                let project = core.store.project(&project_id.to_string())?;
                if !core.unread_updates()?.iter().any(|p| p.id == project.id && p.available_update_tag() == Some(tag.as_str())) {
                    return Err("该发行已读、不是当前更新，或已关闭更新。".into());
                }
                Ok(new(format!("将 {} {} 标为已读", name(&project), short(&tag, 96)), "只处理这个版本，后续发行仍会提醒。", Command::Read { id: project.id, tag }))
            }
            Self::DownloadAsset { project_id, tag, asset_id } => {
                text(&tag, 256, false)?;
                let id: u64 = asset_id.parse().map_err(|_| INVALID)?;
                let project = core.store.project(&project_id.to_string())?;
                let release = project.release.as_ref().filter(|r| r.tag == tag).ok_or(STALE)?;
                let asset = release.assets.iter().find(|a| a.id == id && a.downloadable).ok_or(STALE)?;
                if !(1..=network::MAX_DOWNLOAD_BYTES).contains(&asset.size)
                    || !super::release_links::is_official_attachment(&asset.url, &project.owner, &project.repo, &tag, &asset.name) {
                    return Err("该附件不是当前仓库、当前发行版的官方可下载文件。".into());
                }
                let detail = format!("{} · {} · {} 字节。加入追新内置队列，只下载，不运行安装程序。", repo(&project), short(&tag, 200), asset.size);
                let expected = AssetExpectation::new(release, asset);
                Ok(new(format!("下载 {}", short(&asset.name, 512)), detail, Command::Download { id: project.id, asset: expected }))
            }
        }
    }
}

fn text(input: &str, max: usize, empty: bool) -> Result<&str, String> {
    if input.len() > max || input.chars().any(char::is_control) || (!empty && input.trim().is_empty()) {
        return Err(INVALID.into());
    }
    Ok(input.trim())
}
fn page_start(offset: Option<usize>) -> Result<usize, String> {
    let offset = offset.unwrap_or(0);
    if offset > 100_000 { return Err(INVALID.into()); }
    Ok(offset)
}
fn short(text: &str, n: usize) -> String {
    text.chars().filter(|c| !c.is_control() && !matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')).take(n).collect()
}
fn name(project: &Project) -> String { short(&project.name, 100) }
fn repo(project: &Project) -> String { if project.owner.is_empty() { String::new() } else { format!("{}/{}", project.owner, project.repo) } }

impl Prepared {
    pub(crate) async fn execute(self, core: &Arc<Core>) -> Result<(String, Value), String> {
        match self.command {
            Command::Search { query, updates, offset } => {
                let query = query.to_lowercase();
                let mut projects = core.assistant_projects()?;
                let read = core.store.current_read_tags()?;
                let notes = core.store.repository_notes()?.into_iter().map(|note| (note.repository, note.name)).collect::<std::collections::HashMap<_, _>>();
                projects.retain(|p| {
                    let repository = repo(p).to_lowercase();
                    (!updates || p.available_update_tag().is_some()) && (query.is_empty() || p.name.to_lowercase().contains(&query) || repository.contains(&query)
                        || notes.get(&repository).is_some_and(|label| label.to_lowercase().contains(&query)))
                });
                let total = projects.len();
                let rows: Vec<_> = projects.iter().skip(offset).take(ROWS).map(|p| {
                    let repository = repo(p);
                    let tag = p.release.as_ref().map(|r| short(&r.tag, 120));
                    json!({"projectId":p.id,"name":name(p),"label":notes.get(&repository.to_lowercase()).map(|s| short(s, 80)),"repository":repository,
                        "mode":p.management_mode,"installedVersion":p.installed_version.as_deref().map(|s| short(s, 100)),"latestTag":tag,
                        "status":p.status,"fileStatus":p.file_status,"checkedAt":p.checked_at,"read":p.available_update_tag().is_some_and(|t| read.get(&p.id).map(String::as_str)==Some(t))})
                }).collect();
                let result = if total > rows.len() { format!("找到 {total} 项，本次读取 {} 项。", rows.len()) } else { format!("找到 {total} 项资源。") };
                Ok((result, json!({"savedDataOnly":true,"items":rows,"total":total,"nextOffset":(offset + rows.len() < total).then_some(offset + rows.len())})))
            }
            Command::Assets { id, offset } => {
                let p = core.store.project(&id)?;
                let all = p.release.as_ref().map(|r| r.assets.as_slice()).unwrap_or_default();
                let items: Vec<_> = all.iter().skip(offset).take(ROWS).map(|a| {
                    let downloadable = a.downloadable && (1..=network::MAX_DOWNLOAD_BYTES).contains(&a.size)
                        && p.release.as_ref().is_some_and(|r| super::release_links::is_official_attachment(&a.url, &p.owner, &p.repo, &r.tag, &a.name));
                    json!({"assetId":a.id.to_string(),"name":short(&a.name, 176),"bytes":a.size,
                        "downloadable":downloadable,"recommended":downloadable && p.selected_asset_id==Some(a.id)})
                }).collect();
                let mut downloads = core.store.downloads()?;
                downloads.retain(|d| d.project_id == id);
                downloads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                let recent: Vec<_> = downloads.iter().take(6).map(|d| json!({"name":short(&d.file_name, 160),"tag":short(&d.tag, 100),"status":d.status})).collect();
                Ok((format!("读取 {} 的 {} 个发行附件。", name(&p), items.len()), json!({"projectId":id,"name":name(&p),"tag":p.release.as_ref().map(|r| short(&r.tag, 256)),
                    "items":items,"recentDownloads":recent,"nextOffset":(offset + items.len() < all.len()).then_some(offset + items.len())})))
            }
            Command::LocalDiagnostic(task) => task.run().await,
            Command::Check { id } => {
                let input = id.map_or_else(|| json!({"allowAutoDownload":false}), |id| json!({"projectIds":[id],"allowAutoDownload":false}));
                let result = core.check_updates(&input).await?;
                Ok((format!("已检查 {} 项，发现 {} 项更新，{} 项检查失败。", result["checked"], result["updates"], result["errors"]), result))
            }
            Command::Subscribe { repository } => {
                if core.store.projects()?.iter().any(|p| repo(p).eq_ignore_ascii_case(&repository)) {
                    return Ok((format!("{repository} 已在资源库中。"), json!({"repository":repository,"alreadySubscribed":true})));
                }
                let result = core.handle("add_project", json!({"input":{"repository":repository,"channel":"stable","preference":"auto","managementMode":"software"}})).await?;
                Ok((format!("已订阅 {repository}。"), json!({"projectId":result["id"],"repository":repository})))
            }
            Command::Read { id, tag } => {
                if !core.unread_updates()?.iter().any(|p| p.id == id && p.available_update_tag() == Some(tag.as_str())) { return Err(STALE.into()); }
                let result = core.handle("mark_updates_read", json!({"versions":[{"projectId":id,"tag":tag}]})).await?;
                if result != 1 { return Err(STALE.into()); }
                Ok(("已将这一版标为已读。".into(), json!({"marked":1,"tag":tag})))
            }
            Command::Download { id, asset } => {
                let d = core.queue_assistant_download(&id, &asset)?;
                let file = short(&d.file_name, 176);
                let message = match d.status.as_str() {
                    "queued" | "downloading" => format!("{file} 已在下载队列中。"),
                    "completed" | "installed" => format!("{file} 已有下载记录和本机文件。"),
                    _ => format!("{file} 已有任务，请在下载页查看。"),
                };
                Ok((message, json!({"name":file,"tag":d.tag,"status":d.status})))
            }
        }
    }
}

impl Core {
    fn assistant_projects(&self) -> Result<Vec<Project>, String> {
        let mut projects = self.store.projects()?;
        let downloads = self.store.downloads()?;
        let mut by_project = std::collections::HashMap::<&str, Vec<&super::models::DownloadRecord>>::new();
        for record in &downloads {
            if matches!(record.status.as_str(), "completed" | "installed") { by_project.entry(&record.project_id).or_default().push(record); }
        }
        for p in &mut projects {
            let records = by_project.get(p.id.as_str()).map(Vec::as_slice).unwrap_or_default();
            if p.management_mode == "files" { super::selection::update_indexed_file_status(p, records, &self.data_dir); }
        }
        Ok(projects)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn download_proposal_rejects_replaced_attachment_and_cross_repository_url() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::new(dir.path().to_owned(), true, Arc::new(|_, _| {})).unwrap();
        let mut project = super::super::test_project("owner", "app");
        let project_id = uuid::Uuid::parse_str(&project.id).unwrap();
        project.release = Some(serde_json::from_value(json!({
            "id":8,"tag":"v2","name":"v2","body":"","publishedAt":project.created_at,"url":"https://github.com/owner/app/releases/tag/v2","prerelease":false,
            "assets":[{"id":99,"name":"app.exe","size":15,"url":"https://github.com/other/app/releases/download/v2/app.exe","contentType":"application/octet-stream","digest":null,"kind":"installer","compatible":true,"downloadable":true,"installable":true,"score":100,"reason":"Windows"}]
        })).unwrap());
        let tool = || Tool::DownloadAsset { project_id, tag:"v2".into(), asset_id:"99".into() };
        core.store.put_project(&project).unwrap();
        assert!(tool().prepare(&core).is_err());
        project.release.as_mut().unwrap().assets[0].url = "https://github.com/owner/app/releases/download/v2/app.exe".into();
        core.store.put_project(&project).unwrap();
        let proposal = tool().prepare(&core).unwrap();
        project.release.as_mut().unwrap().assets[0].size += 1;
        core.store.put_project(&project).unwrap();
        assert!(proposal.execute(&core).await.is_err());
        assert!(core.store.downloads().unwrap().is_empty());
    }

    #[test]
    fn rejects_unregistered_tools_unknown_fields_and_forged_actions() {
        for (name, args) in [("exec", r#"{"command":"dir"}"#), ("check_updates", "{}"),
            ("check_updates", r#"{"target":"all","allowAutoDownload":true}"#),
            ("search_library", r#"{"query":"","query":"X","updates_only":false}"#),
            ("search_library", r#"{"tool":"check_updates","query":"","updates_only":false}"#)] {
            assert!(Tool::parse(name, args).is_err());
        }
        assert!(Tool::parse("search_library",r#"{"query":"","updates_only":true}"#).is_ok());
        assert_eq!(descriptions(Permission::ReadOnly, true).len(), 2);
        assert_eq!(descriptions(Permission::Confirm, true).len(), 6);
        assert_eq!(descriptions(Permission::Full, false).len(), 6);
        assert_eq!(descriptions(Permission::Full, true).len(), 7);
        assert!(Tool::parse("local_diagnostic", r#"{"task":"windows_version"}"#).unwrap().is_local_diagnostic());
        for args in [r#"{"task":"powershell_version","command":"Write-Output 1"}"#, r#"{"task":"arbitrary"}"#] {
            assert!(Tool::parse("local_diagnostic", args).is_err());
        }
    }
}
