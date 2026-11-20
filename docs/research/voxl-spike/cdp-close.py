# Close Chromium cleanly over CDP (Browser.close), the way the stop hook would before the container stops.
import asyncio, json, sys, urllib.request, websockets
async def main():
    ws_url = json.load(urllib.request.urlopen("http://localhost:9223/json/version"))["webSocketDebuggerUrl"].replace("127.0.0.1:9222", "localhost:9223")
    async with websockets.connect(ws_url) as ws:
        await ws.send(json.dumps({"id": 1, "method": "Browser.close"}))
        print("Browser.close:", await ws.recv())
asyncio.run(main())
