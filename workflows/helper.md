A note you hand on — to your parent or a human — goes in `{{run.dir}}/handoffs/`, never `/tmp`.

## helper

Complete this delegated goal:

{{goal}}

Mode: `{{mode}}`
{{modeRule}}

Linked Thread: `{{thread}}`
Parent Run: `{{parent}}`

If you need clarification from your parent while working, call `collie_ask` with
`thread: "{{thread}}"` and `to: "{{parent}}"`.

When finished, deliver your final structured report via `collie_reply` on Thread
`{{thread}}` (or submit your Output). Collie reports your result back to your parent and
closes this helper session automatically (`closes: "reported"`).
