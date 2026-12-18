---
"@routa-ts/cli": patch
---

Make a taken port actionable. When the server cannot listen because the port is in use, `routa dev` prints `Port 3000 on 127.0.0.1 is already in use. Stop the process using it, or set PORT to another port.` after `api.start_failed`, even with logging off. `routa start` reports `addressInUse` and suggests setting `PORT`. When the dev server exits by itself, `routa dev` now says so and that it restarts the server when a file changes, instead of watching silently with no server.
