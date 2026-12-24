# Third-party notices

## [openclaw/acpx](https://github.com/openclaw/acpx/tree/efc2088abc49b0cb4fb867b4df9707b5ce90f72e)

Adapted src/acp/client.ts, src/acp/observed-stream.ts, src/async-control.ts, src/runtime/engine/reconnect.ts, src/runtime/engine/reuse-policy.ts, src/runtime/engine/manager.ts (including single-store open and unified shutdown/in-flight drain in lines 440-500), src/session/queue/owner-turn-controller.ts, and src/acp/agent-command.ts for synchronous JSON-RPC delivery, per-turn cancellation/shutdown control, watchdog timer cleanup, capability-based session restore, healthy ACP connection reuse, model/config option handling, and Gemini CLI version adaptation in src/drivers/acp-driver.mjs, src/acp/connection.mjs, src/acp/session-adapters.mjs, src/acp/session-pool.mjs, src/conductor/turn-watchdog.mjs, src/conductor/turn-controller.mjs, and src/conductor/runtime.mjs. Adapted test/conformance-prompt-scopes.test.ts, test/conformance-process-cleanup.test.ts, test/connect-load.test.ts, test/turn-controller.test.ts, test/client.test.ts, and test/runtime-manager.test.ts (including single-instance factory/close lifecycle assertions in lines 1374-1391) into the stdio fixture, test/dispatch-history.test.mjs, test/v2-stdio-migration.test.mjs, test/acp-session-adapters.test.mjs, test/acp-connection-reuse.test.mjs, test/turn-controller.test.mjs, test/lifecycle-cancel.test.mjs, and test/unified-runtime.test.mjs.

MIT License

Copyright (c) 2025 OpenClaw Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## [Fei-Craft/Agent-Bridge](https://github.com/Fei-Craft/Agent-Bridge/tree/50f154f21fb7df37aaf65dfa0883a8b771e91911)

Adapted reset_turn, configOptions refresh, and per-CLI model/mode option handling in src/agent_bridge/adapters/acp.py (excluding automatic yolo/bypass permission escalation) to per-run event and text buffers in src/conductor/runtime.mjs, src/acp/session-adapters.mjs, and the prompt tool cache in src/drivers/acp-driver.mjs. Adapted _stall_watch, shielded cancel cleanup, and idle unload timers (_cancel_idle / _schedule_idle) in src/agent_bridge/registry.py to src/conductor/turn-watchdog.mjs, src/acp/session-pool.mjs, and src/conductor/runtime.mjs. Adapted test_late_turn_result_does_not_overwrite_cancelled and stall/turn-timeout watchdog tests in tests/test_registry.py to test/lifecycle-cancel.test.mjs and test/turn-timeouts.test.mjs.

MIT License

Copyright (c) 2026 Fei2411

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk/tree/be37b5cdb5842d3ba256162956489f1fdc06ab3a)

Adapted `examples/parallel-calls/client.ts` (single-client and dual-client concurrent `Promise.all` MCP tool call assertions) into `test/v2-stdio-migration.test.mjs` against `server.mjs` over stdio with zero SDK or network dependencies. Upstream is dual-licensed / transitioning between Apache-2.0 and MIT; the complete verbatim upstream license file (including both Apache-2.0 and MIT license texts and CC-BY-4.0 documentation notice) is preserved in `third-party/mcp-typescript-sdk/LICENSE`.

- Apache License, Version 2.0 (see verbatim text in `third-party/mcp-typescript-sdk/LICENSE`)
- MIT License:

Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
