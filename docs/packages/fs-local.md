# @agent-crawler/plugins/providers/fs-local

Local filesystem `FsProvider` for `ctx.fs`. Owns path resolution and bounded
file reads only.

**Role:** Service Provider. **Status:** implemented.

Paths resolve against the configured `cwd`; reads decode UTF-8, count lines,
enforce a byte cap, and map errno failures to stable `HarnessError` codes.

Reserved for later: symlink policy and writes.
