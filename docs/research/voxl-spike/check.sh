#!/bin/sh
# Report whether the demo site still sees us logged in.
A="agent-browser --session voxl-spike-check-$$ --cdp 9223"
$A tab new https://the-internet.herokuapp.com/secure >/dev/null; $A wait --load load >/dev/null 2>&1; $A wait 1000 >/dev/null; echo "landed on: $($A get url)"; $A close >/dev/null 2>&1
