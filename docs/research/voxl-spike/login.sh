#!/bin/sh
# Log in to the demo site over CDP on :9223, in a new foreground tab (a background tab of a headful Chromium ignores clicks).
A="agent-browser --session voxl-spike-login-$$ --cdp 9223"
$A tab new https://the-internet.herokuapp.com/login >/dev/null
$A fill 'input#username' tomsmith >/dev/null; $A fill 'input#password' 'SuperSecretPassword!' >/dev/null
$A click 'button[type=submit]' >/dev/null; $A wait --url '**/secure' >/dev/null 2>&1; echo "login: $($A get url)"; $A close >/dev/null 2>&1
