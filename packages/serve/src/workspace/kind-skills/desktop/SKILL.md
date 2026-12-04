---
name: desktop-computer
description: Use a desktop computer (a Mac, or a Linux desktop) through computer_observe, computer_act, computer_screenshot and a codemode script's `computer`. It covers reading an app's elements, acting on them by ref, running known steps as one script, checking what happened, recovering, and reading the computer's refusals. Use when a run has a desktop and the task needs its apps or its windows.
---

# Using a desktop

The run has a desktop, rented while the run lives. You read an app's window as a list of its elements and act on
them by their refs, the way an accessibility tool does. Where the desktop can't list elements (no `ui` group), you see
it through screenshots and act at their pixels. The tools say which one you have.

## The tools

**`computer_observe` `{app?, image?, full?}`** shows an app's window (the one in front when you name none) as compact
lines, one per element:

```
state s3 · com.apple.Notes "Notes" · window "Groceries" 900×700 pt
@e1 window "Groceries"
  @e4 textbox "Title" = "Groceries" [focused]
  @e7 button "Save"
```

Each line is a ref (`@e7`), a role, a name, a value after `=`, what else the element says in parentheses (a help tag)
and flags in brackets. A child is indented under its parent. When an app draws its own window, the computer can't
list its elements: the outline says so, the window's picture comes with it, and you act at points in that picture. The head line names the **state** (`s3`). `image: true` adds the window's picture, which you need only for
what elements can't tell you: layout, colours, images. `full: true` lists every element, not only the named or
actionable ones.

**`computer_act` `{app?, steps, state?, expect?, observe?}`** runs steps in order:

| Step | What it does |
|---|---|
| `{press: "@e7"}` | The element's own action (a button's press, a menu item's pick). The surest step. |
| `{set: "@e4", value: "Milk"}` | Sets a field's text, a slider's value, a switch's `"on"` or `"off"`. |
| `{click: "@e7"}` or `{click: [x, y]}` | A click on the element, or at a point; `button: "right"`, `count: 2`. |
| `{type: "text", into?: "@e4"}` | Types, into the element when named, else where the focus is. |
| `{key: "super+s"}` | A key or a chord: names or one character, joined by `+` (`enter`, `ctrl+shift+t`). |
| `{scroll: "@e9", dy: 300}` | Scrolls by points: `dy` above 0 shows what is below. |
| `{drag: [[x1, y1], [x2, y2]]}` | Presses at the first point, lets go at the last. |
| `{perform: "@e7", action: "AXShowMenu"}` | One of the element's own platform actions. |

Each step answers its **route** (`semantic`: through the element; `page`: through the page; `background`: an event to
the app; `foreground`: the real pointer and keys) and whether a readback **verified** it. The answer ends with whether
the window changed and its new state. `expect: {text: "Saved"}` waits after the steps until that text shows (`gone:
true`: until it is gone); no steps and an expect is a wait. `observe: true` adds the new outline: one call instead of
two. The first refused step stops the rest.

Prefer refs. A step at a point (`[x, y]`, in the window's points) is read against a state, the last one you observed
unless you name another, and is refused as **stale** once the window moved or redrew under it: observe again and use
the new state.

**`computer_screenshot` `{region?}`** is the whole screen, or `region: [x, y, w, h]` of it, in screen pixels.

**Scripts: `codemode`.** A `codemode` script has the desktop as `computer`, and codemode's description gives its
types for this desktop: its apps, its windows, its screen and input, and, where the desktop has them, its shell
(`computer.shell.run`) and its files (`computer.files`). The body is an async function: `await` the calls and `return`
what you need. Each call is a call of its own, asked about and recorded like the tools': a command is held to your
bash setting; a file written needs write among your tools, and a file read, listed or looked up needs read, each then
held to that tool's setting. A call that needs a person's OK stops the script until they answer.

```js
const notes = computer.app("com.apple.Notes");
await notes.observe();
const title = notes.find({ role: "textbox", text: "Title" })[0];
await notes.set(title.ref, "Groceries");
const saved = await notes.key("super+s", { expect: { text: "Saved" } });
return { saved: saved.expect, state: saved.state };
```

The tools are there too, as `tools.computer_observe(...)` and `tools.computer_act(...)`. A screenshot comes with its
pixels: `image(shot)` shows it to you, as returning it does.

**When your tools have no `codemode`**, there is no `computer` either: the desktop's apps, shell and files are
`computer_op`, one call per op with its arguments, named as `computer`'s methods are:
`computer_op({op: "shell.run", args: {command: "hostname"}})`,
`computer_op({op: "apps.open", args: {id: "firefox-esr", url: "https://example.com/"}})`. Every answer is text, and a
failed op never throws: an op that ran answers JSON (shell.run's has `exitCode`, `stdout`, `stderr`). A refused op
answers the gate's words, which open with `Permission denied:` or `The user denied this`, or give the tool's name then
`is read-only for this agent, so this call was refused:` or `can't be called:`. A failed op answers its error's words.
Neither is JSON: check before you parse. Codex on a model it runs its own code mode for runs scripts there, and they
call the tools in your list, `computer_op` among them. Codex's exec has no top-level `return` (it is a SyntaxError
there, and nothing runs): a script's output goes through `text(...)`, and a script `JSON.parse`s an op's answer. Codex
on any other model has `codemode`, as above. A run whose `codemode` is set to deny, on any harness but Codex on a model
it runs its own code mode for, has no scripts: call `computer_op` as a tool, one op per call, beside the step tools,
which such a run is handed under a code-only computer setting too.

**The screen itself.** Prefer an app's steps. A script's `computer.input.act([...])` is the screen-level way out, at
screenshot pixels (`computer.screen.shot()`), for what one app's window can't reach: a drag from one app to another (a
file from Finder into a Mail message), or anything outside every window.

**Only what you were given.** An agent's computer setting may leave some out: a code-only agent drives the desktop from
`codemode` alone, with no `computer_observe`, `computer_act` or `computer_screenshot` in its tool list; an agent whose
exec is off has no `computer.shell`, no `computer.processes` and no bash; one not given read has no `computer.files`
read, list or stat, and one not given write no `computer.files.write`; a file, shell or process op whose tool is set to
deny, or to an ask no one can answer here, is left out the same way. Where the desktop has the `apps` group a
script opens apps with `computer.apps`, and on a desktop with no ui group the tools open the app they name (below);
otherwise it uses the desktop's own launcher through the screen. Use what your tool list and codemode's types show.

## The run's folder

Where the run's folder is mounted on the desktop, it is `/workspace`: save there what the run should keep, from a
script, the terminal or an app's Save dialog. The desktop's terminal opens in the desktop user's home, not in
`/workspace`, so `cd /workspace` first or give the full path. Where the folder is not mounted, the server says so, and
what you save on the desktop stays there.

## How to work: observe, then act by ref, then check

1. **Observe** the app first. Find your target by its name and role, and note its ref.
2. **Act** by ref. Several steps you are sure of go in one `computer_act`: set a field, press a button. End the call
   where you need to see the result.
3. **Check** what the answer says: each step's route and verified, `changed`, and the expect's `met` or `unmet`. A
   step that ran is not proof the app did what you meant. When the answer doesn't settle it, observe again.
4. **Recover.** A refused step says why. `stale`: observe again, then act on the new refs or state. Nothing changed:
   a dialog may be in front, or the element may be disabled (`[disabled]`). Try once more another way (`press`
   instead of `click`, the keyboard instead of the pointer, a menu instead of a button), then change approach.

## When to write a script

A `codemode` script is one call of yours where tools would be many. Use one when:

- **You know the steps.** A form you have seen, a menu path you know, a sequence you have done once: run it as one
  script with an `expect` at the end, instead of one act per step.
- **You need a few facts out of a big window.** Observe and `find()` inside the script, and return only what the next
  decision needs: a ref, a value, a count, three rows. Never return whole observations: their elements are long, and
  you pay for every line you read. `find({ role, text, id })`: a role is the same name on every OS, a text matches
  the name, the value or what the parentheses say, and an id is the app's own for the element.
- **You loop.** Scroll a list until a row shows, or read each row of a table.

Don't script steps you have not seen yet. When you are unsure what is on the screen, observe before you act, by tool
or inside the script, and decide from what it shows.

## Without the ui group (a Linux desktop)

The desktop lists no elements. `computer_observe` answers a screenshot of the whole screen, and `computer_act`'s steps
are raw input at its pixels: `click`, `type`, `key`, `scroll` and `drag` at points, with no refs, no states and no
expect. `press`, `set` and `perform` are refused. Take the points from the latest screenshot, aim at the middle of a
target, and take another screenshot to see what your steps did. Click a field before typing into it.

Open an app from a script with `computer.apps.open("mousepad")`, by its id, its name or its program: it answers once
the app's window shows in front, and the app stays open. `computer.apps.list()` names the apps the desktop has (the
text editor, the terminal, Firefox). App ids come from `apps.list`: call it before `apps.open`. With the tools, name the app: `computer_observe` or `computer_act` with
`app: "org.xfce.mousepad"` opens it, or brings it in front, first. A screenshot with no app in front lists the ids. `computer.shell.run` ends everything its command started when it returns, so an
app it starts closes at once; `computer.processes.start` keeps a program that is not one of the listed apps. A Linux
desktop lists and opens no app whose desktop file its own user could change, such as one written with
`computer.files.write`: `apps.open` of one by its id is refused, naming the file. `computer.apps.open(id, { url })`
opens a URL with a scheme or an absolute path in the app (on Linux nothing else, and never a url starting with `-`).
Where write is granted, an app you open, with a url or without one, can do what a shell does: it reads its config from
the user's home, which you can write, and the path may be a file you wrote.

## Habits that work

- **The keyboard is exact.** `super+a` (Mac) or `ctrl+a` selects all, `escape` closes a menu or a dialog, `enter`
  confirms. A chord doesn't depend on where things are drawn.
- **Dialogs first.** A sheet, an alert or a permission prompt blocks the window under it: answer it, then go on.
- **Wait by expecting.** Put an `expect` on the step that starts something slow, rather than observing in a loop.
- **The right app.** Name the app (`app: "com.apple.Notes"`) when more than one is open. In a script,
  `computer.apps.open(id)` opens one, and `computer.app(id)` binds it.

## When a tool answers an error

Errors come in words, and they say what was wrong. Read them, act on what they say, and don't repeat the same call.

- **"The person had this computer"**: a person took the desktop over and has handed it back, and your act was not
  done. The screen may have changed: observe again before you act.
- **A step refused as `unsupported`** names what this desktop can't do. Use another step.
- **The computer is gone or unreachable**: the run's desktop ended. Don't keep calling. Say what you finished and what
  you could not.

## Time and cost

The desktop lives only for the run's lifetime and may be billed while it runs. Make a short plan first: which app,
which steps, what will show success. Script what is certain, observe what is not, and stop once the task is done or
can't be done. Don't type secrets you were not given for this task.

## Finishing

Before you call the task done, check the result: an observe that shows it, or a screenshot when it is visual. Say what
it shows in your answer, and name anything you could not finish or check.
