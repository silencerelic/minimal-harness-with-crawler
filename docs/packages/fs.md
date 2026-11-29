# @agent-crawler/core/fs

Service Definition for the filesystem seam (`ctx.fs`): provider registry plus
`stat()` and `readFile()`. Consumers never import a concrete filesystem.

**Role:** Service Definition. **Status:** implemented.

`registerProvider()` is a reversible effect; `stat()` and `readFile()` select
the configured provider (or the single usable one) at execution time and fail
loud with a structured code when selection is ambiguous or empty. Path
resolution and byte limits belong to the provider.

Reserved for later: write policy, observation events, and sandbox integration.
