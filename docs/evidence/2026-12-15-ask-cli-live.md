# Asking a decision from a shell script, 15 December 2026

A bounded live check of `cab-assistant ask` ([#1994](https://github.com/chrisbanes/cab/issues/1994),
[usage](../ask.md)) on branch `cb/cab-1994b-ask-cli`, based on `9113146c`. The real
`cab-assistant` service (`dist/assistant/server/cli.js serve`) ran on a throwaway data
directory and a free port (62477), with a password set through `cab-assistant password` and
a credential named `Deploy script` issued with `credential issue --scope read-write`. The
credential went to a file readable only by its owner; the script read it with
`--token-file`. No agent runtime ran: an outside decision never runs one.

The script, with `cab-assistant` on the `PATH` running the built `cli.js`:

```sh
#!/bin/sh
# Asks the operator whether to deploy, waits for the answer, and acts on it.
export CAB_ASSISTANT_URL=http://127.0.0.1:62477
out=$(cab-assistant ask "Deploy 4.2 to production?" \
  --token-file "$TOKEN_FILE" \
  --context "Staging has run clean for two days." \
  --option "Deploy=Ships 4.2 to every user now" \
  --option "Wait=Keeps 4.1 live until tomorrow" \
  --recommended Deploy \
  --deadline "$(date -u -v+2H +%Y-%m-%dT%H:%M:%SZ)" \
  --preparation-minutes 15 \
  --subject "Release 4.2" \
  --wait --timeout 900)
code=$?
echo "$out"
echo "exit code: $code"
[ $code -eq 0 ] && echo "chosen: $(printf '%s' "$out" | jq -r '.decision.answers.answer.optionIds[0]')"
exit $code
```

While the script waited, a page in the preview browser signed in to the web app at
`http://127.0.0.1:62477`. Today showed the decision with the headline, `Asked from outside
cab by Deploy script`, the context, both options with their consequences, `Deploy ·
Recommended`, and `At risk: due …; allow 15 min to prepare`. The page chose Deploy and
pressed Answer.

## Result

The operator answered 23 s after the decision was asked, and the script then printed:

```
{"apiVersion":1,"decision":{"id":"e0378b12-fc47-45f0-a9b9-d14c4b8dc83f","threadId":"d6d38bd5-5c0d-46b6-b783-d73fce6fb044","taskId":"860ee118-2a29-413e-b53f-b6f4dc413813","revision":4,"status":"answered","kind":"form","question":"Deploy 4.2 to production?","form":{"version":1,"questions":[{"id":"answer","label":"Deploy 4.2 to production?","description":"Staging has run clean for two days.","required":true,"options":[{"id":"Deploy","label":"Deploy","description":"Ships 4.2 to every user now"},{"id":"Wait","label":"Wait","description":"Keeps 4.1 live until tomorrow"}],"customAllowed":false,"recommended":["Deploy"],"kind":"single-choice"}]},"answers":{"answer":{"optionIds":["Deploy"],"text":""}},"createdAt":1797349382043,"disposedAt":1797349405054,"snoozedUntil":null,"deadline":1797356581000,"preparationMinutes":15,"atRisk":false,"outside":{"credentialId":"60c35823-2681-4d2f-ac5d-1f2ece5efd7e","name":"Deploy script"}}}
exit code: 0
chosen: Deploy
```

Its exit code was 0, and stderr was empty. Neither stdout nor stderr contained the
credential (`grep -c` of the token: 0 in each). The decision read back as `answered`, with
the form, recommended option, deadline and preparation minutes the script asked for. The
service and the browser tab were then stopped.
