mod assistant;
pub mod core;
mod diagnostic;
mod host;
mod github;
mod github_oauth;
mod github_cache;
mod github_feed;
mod reader;
pub mod proxy;
mod secrets;

pub fn run() {
    host::run();
}
