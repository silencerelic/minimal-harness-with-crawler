# @agent-crawler/core/error

Shared failure taxonomy. `HarnessError` carries a stable machine-readable `code`
across service boundaries.

**Role:** zero-dependency utility. **Status:** implemented.

Every behavior layer raises `HarnessError` with a stable code at its own
boundary; domain subclasses are reserved, not required.
