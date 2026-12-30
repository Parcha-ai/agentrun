---
packages: @parcha/pi-browser
kind: fix
---
`scroll` with `"to": "bottom"` on the CDP driver says a page grew when the page asks for more, or draws it, a moment after
the quiet that follows the scroll, as a busy page does. A page that has not grown by then is watched for 400 ms more, and
one that asks for something meanwhile is waited for, within the same 3 seconds as before. A page that does not grow takes
about 400 ms longer to say so. `up`, `down`, `top` and a panel that scrolls are unchanged.
