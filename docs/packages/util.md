# @agent-crawler/core/util

Shared guards for values crossing untrusted boundaries (config YAML, provider
JSON, model tool arguments). It owns no service and registers no plugin.

**Role:** zero-dependency utility. **Status:** implemented.

`isRecord()` narrows `unknown` to a plain object without asserting, so every
parser can validate before reading fields. Modules that need a broader boundary
contract keep that validation local; only the common guard lives here.
