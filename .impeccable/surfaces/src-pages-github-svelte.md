---
version: 1
slug: "src-pages-github-svelte"
primary_target: "src/pages/Github.svelte"
related_targets: ["src/components/GithubDetail.svelte"]
---

# GitHub daily management

Scope: Operate surfaces inside ReleaseHub's approved desktop utility. The existing sidebar/list composition and daily GitHub operations remain. The AI assistant has a separate surface. Minimum window 960×640; default 1280×840.

## Direction contract

THESIS: Manage repositories next to the software library instead of treating the website as the main workspace.

OWN-WORLD: Inherit the active soft-UI design tokens and compact rows; retain the light and dark variants.

STORY: Explicitly connect an account, inspect repositories and README, then choose Star, subscription, or a confirmed description/homepage change.

FIRST VIEWPORT: Account row, repository tabs and search, then a compact list. Above 1250px the selected detail sits alongside; smaller supported windows switch to detail with a visible return action.

FORM: seed: none (pinned). The user confirmed retaining the current sidebar and list structure. Login, empty, error, private and disconnected states use the same frame; development demonstrations are clearly labelled and cannot mutate real accounts.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

No shipping raster imagery added. Existing design documentation is preserved; verify the extension against it rather than rewrite the visual system.
