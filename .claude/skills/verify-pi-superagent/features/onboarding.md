# Shared Ravn instance setup

Use a verification hostname with a Cloudflare Access application restricted to Ravn's identity provider and
an `@ravn.co` email. Deploy the verification Worker with `SHARED_INSTANCES=true`, the verification Access team
and audience, and its own storage. Let GitHub reach only the signed inbound webhook path documented in the README.
Use a test repository you administer and a provider account with a model ready to respond.

1. Start a timer when you open the URL and sign in. Click **Create instance**. Create a private GitHub App under
   the repository's owner and install it on just the test repository. Select it and authorize the App.
2. Connect a provider through Pi, choose a model, and inspect the proposed repository policy. Reload before
   finishing and check that the repository and connected provider are still available. Click **Finish setup**.
3. Open chat, send `Reply with the single word: ok`, and stop the timer when the reply arrives. Record elapsed
   time for each fresh run and the longest step. A run waiting for GitHub organization approval is distinct from
   a run with ready accounts. Verify the setup policy reached the intended repository or the UI links to a PR.
4. From a second Ravn account, verify the first instance is absent from the directory. Try its setup URL, chat
   URL, and WebSocket endpoint. The second account sees no repository details or transcript and cannot open a socket.
5. Run the GitHub feature recipe against the new App. Confirm the signed delivery is routed to this instance and
   the agent's draft is authored by this App. Repeat after the installation token has expired with the same
   existing instance and confirm clone and push still work.

Record the repository and test PR URLs and the run evidence. Return the test repository and verification Worker
to their original state, closing only artifacts created for the run. Keep credentials and OAuth callback URLs out
of screenshots and logs.
