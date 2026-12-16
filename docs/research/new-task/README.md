# New Task in Collie Desktop

Both versions show Atlas on Studio with Laptop as the local Machine. The list includes
one matching checkout, two clones named maps and a long path. Open a frame for the
full-size rendering.

| State                 | Size     | Theme | Before                                             | After                                            |
| --------------------- | -------- | ----- | -------------------------------------------------- | ------------------------------------------------ |
| Empty                 | 960x720  | light | [Before](before/960x720-light-empty.png)           | [After](after/960x720-light-empty.png)           |
| Empty                 | 960x720  | dark  | [Before](before/960x720-dark-empty.png)            | [After](after/960x720-dark-empty.png)            |
| Empty                 | 1440x900 | light | [Before](before/1440x900-light-empty.png)          | [After](after/1440x900-light-empty.png)          |
| Empty                 | 1440x900 | dark  | [Before](before/1440x900-dark-empty.png)           | [After](after/1440x900-dark-empty.png)           |
| Multiline goal        | 960x720  | light | [Before](before/960x720-light-filled.png)          | [After](after/960x720-light-filled.png)          |
| Multiline goal        | 960x720  | dark  | [Before](before/960x720-dark-filled.png)           | [After](after/960x720-dark-filled.png)           |
| Multiline goal        | 1440x900 | light | [Before](before/1440x900-light-filled.png)         | [After](after/1440x900-light-filled.png)         |
| Multiline goal        | 1440x900 | dark  | [Before](before/1440x900-dark-filled.png)          | [After](after/1440x900-dark-filled.png)          |
| Reading checkouts     | 960x720  | light | [Before](before/960x720-light-pending.png)         | [After](after/960x720-light-pending.png)         |
| Reading checkouts     | 960x720  | dark  | [Before](before/960x720-dark-pending.png)          | [After](after/960x720-dark-pending.png)          |
| Reading checkouts     | 1440x900 | light | [Before](before/1440x900-light-pending.png)        | [After](after/1440x900-light-pending.png)        |
| Reading checkouts     | 1440x900 | dark  | [Before](before/1440x900-dark-pending.png)         | [After](after/1440x900-dark-pending.png)         |
| Checkout read refused | 960x720  | light | [Before](before/960x720-light-read-refused.png)    | [After](after/960x720-light-read-refused.png)    |
| Checkout read refused | 960x720  | dark  | [Before](before/960x720-dark-read-refused.png)     | [After](after/960x720-dark-read-refused.png)     |
| Checkout read refused | 1440x900 | light | [Before](before/1440x900-light-read-refused.png)   | [After](after/1440x900-light-read-refused.png)   |
| Checkout read refused | 1440x900 | dark  | [Before](before/1440x900-dark-read-refused.png)    | [After](after/1440x900-dark-read-refused.png)    |
| Creation refused      | 960x720  | light | [Before](before/960x720-light-create-refused.png)  | [After](after/960x720-light-create-refused.png)  |
| Creation refused      | 960x720  | dark  | [Before](before/960x720-dark-create-refused.png)   | [After](after/960x720-dark-create-refused.png)   |
| Creation refused      | 1440x900 | light | [Before](before/1440x900-light-create-refused.png) | [After](after/1440x900-light-create-refused.png) |
| Creation refused      | 1440x900 | dark  | [Before](before/1440x900-dark-create-refused.png)  | [After](after/1440x900-dark-create-refused.png)  |

[Open checkout picker at 960×720](after/960x720-light-picker.png)

## Reproduce the comparison

Use the [fixture revision](https://github.com/cego/collie/commit/ae633ba93dff8c244fbcda2e49a8ef818d18f3ba)
for the original form and the [redesign revision](https://github.com/cego/collie/commit/d5a492a3e53ff07bebd5ef9180f98c8df4440ede)
for the new form. Follow the [Desktop setup](../../../desktop/README.md#new-task-scenes)
in each checkout. The screenshots use Linux Lavapipe, the bundled OpenCode fonts and
a fresh home. Run this from `desktop/` at each revision.

```sh
cargo build --locked -p collie-desktop-board --example scenes
out=$(mktemp -d)
mkdir -p "$out/state"
export HOME="$out" XDG_STATE_HOME="$out/state" XDG_RUNTIME_DIR="$out"
export VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json
for size in 960x720 1440x900; do
  for theme in light dark; do
    for state in empty filled pending read-refused create-refused; do
      target/debug/examples/scenes --scene "new-task-$state" --size "$size" \
        --theme "$theme" --scale 1 --at 1 --snap "$out/$size-$theme-$state.png"
    done
  done
done
```

For the additional picker frame, run the redesigned `new-task-picker` scene with
`--size 960x720 --theme light --scale 1 --at 1`. The old filled scene leaves the list
expanded after choosing Atlas. The redesigned form resolves Atlas on open, so the
filled scene keeps the goal in focus. Both refusals come from the fake core.
