# Render from the repository root, with vhs, bash and `sync-ctx` on PATH:
#   npm install && npm link && vhs docs/demo.tape      (writes docs/demo.gif; keep it under 1 MB)
# The demo edits a temporary copy of examples/, so the working tree stays clean.
# It uses examples/multi-agent-team (4 agents, assumed base prefix), which shows ~37.6%;
# the README demo figure 47.7% comes from test/fixtures/demo.
Output docs/demo.gif

Require sync-ctx
Require node

Set Shell "bash"
Set FontSize 14
Set Width 1100
Set Height 620
Set TypingSpeed 25ms

Hide
Type `demo="$(mktemp -d)" && cp -r examples "$demo" && cd "$demo" && clear`
Enter
Sleep 1s
Show

Type "sync-ctx stats examples/multi-agent-team/team.ctx.md"
Enter
Sleep 3s

Type "sync-ctx build examples/multi-agent-team/team.ctx.md"
Enter
Sleep 2s

# node rather than sed: in-place editing flags differ between platforms.
Type `node -e "const fs=require('fs'),f='examples/multi-agent-team/team.ctx.md';fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace('Validate every request body','Validate every request body and query string'))"`
Enter
Sleep 2s

Type "sync-ctx diff examples/multi-agent-team/team.ctx.md"
Enter
Sleep 6s

Hide
Type `cd - >/dev/null && rm -rf "$demo"`
Enter
Sleep 500ms
