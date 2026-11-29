# @agent-crawler/plugins/tools/fs

Model-facing `read` tool over `ctx.fs`. Owns schema, validation, the line
window, rendering, and prompt guidance; never a concrete provider.

**Role:** Consumer of the filesystem seam. **Status:** implemented.

`read` validates `path` / `offset` / `limit`, renders line-numbered windows,
clips oversized output, registers its prompt section (order 130), and disposes
both with the plugin fiber.

This package intentionally ships only `read`. Write, edit, and search tools are
reserved for later milestones and should be separate config flags, matching the
upstream harness.
