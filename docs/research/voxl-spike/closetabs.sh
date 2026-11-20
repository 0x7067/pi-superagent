#!/bin/sh
# Close every page tab except one, then log out, so a case starts from a clean state.
curl -s localhost:9223/json/list | python3 -c 'import json,sys;ids=[t["id"] for t in json.load(sys.stdin) if t["type"]=="page"];print("\n".join(ids[1:]))' | while read id; do curl -s localhost:9223/json/close/$id >/dev/null; done
A="agent-browser --session voxl-spike-lo-$$ --cdp 9223"; $A open https://the-internet.herokuapp.com/logout >/dev/null 2>&1; $A open about:blank >/dev/null 2>&1; $A close >/dev/null 2>&1
