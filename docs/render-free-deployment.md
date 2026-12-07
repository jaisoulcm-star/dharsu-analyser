# Render free deployment

This Blueprint deploys the FastAPI Analyzer as one public Render web service. It
is a small cloud deployment for the hackathon requirement and supports health,
diagnosis, and evaluation endpoints. It does not deploy the full dashboard/API/
database stack or enable Kubernetes recovery. Recovery stays in `simulate`
mode.

## Current free deployment

The current service is [dharsu-analyser.onrender.com](https://dharsu-analyser.onrender.com).
Commit `48ad9af` is live on the Free plan. The `/health` endpoint returned HTTP
200 after deployment; see [the recorded check](evidence/render-deployment-48ad9af.md).
The service runs with GenAI disabled and does not need an API key for its health
or deterministic diagnosis paths.

## Deploy

1. Push this repository to a Git provider connected to your Render account.
2. In Render, create a **Blueprint** from that repository and use the committed
   root `render.yaml`.
3. Choose the **Free** plan. When prompted for secret environment values, set
   `SENTINEL_ANALYZER_API_KEY` to a long random value. Set `GEMINI_API_KEY` to
   your provider key if you want live model inference. Add secrets in Render's
   dashboard only; never commit them to `render.yaml`, `.env.example`, or source.
4. Wait for the Blueprint deploy to finish, then copy the service's `onrender.com`
   URL from the Render dashboard.

Render supports Docker web services, a `free` plan, `rootDir`,
`dockerfilePath`, and `healthCheckPath` in Blueprint configuration. Its web
service assigns a port through `PORT`; the Analyzer image now listens on that
value and falls back to port `8001` for local and Kubernetes runs. Secret
placeholders use `sync: false` and are entered in the dashboard. See the
[Blueprint reference](https://render.com/docs/blueprint-spec) and
[environment-variable guidance](https://render.com/docs/configure-environment-variables).

## Verify the deployed component

Free Render services sleep after 15 minutes without incoming traffic and the
next request can take about a minute to wake the service. Free services can also
restart, and Render describes this tier as intended for testing rather than
production. The free allowance is 750 instance hours per workspace each month;
bandwidth/build overages can affect services depending on account billing
settings. Keep the service on `free`, avoid paid add-ons, and check the Render
usage page. See [Render's free instance limits](https://render.com/docs/free).

```bash
export SENTINEL_URL="https://YOUR-SERVICE.onrender.com"
curl -fsS "$SENTINEL_URL/health"
curl -fsS "$SENTINEL_URL/llm/status"
```

The first endpoint should report `status: ok`. The second reports whether the
LLM provider is configured, without returning the key. Keep the API key out of
shell history when invoking protected operations; use a local prompt or secret
manager to set `SENTINEL_ANALYZER_API_KEY`, then run:

```bash
curl -fsS -X POST "$SENTINEL_URL/eval/run" \
  -H "X-API-Key: $SENTINEL_ANALYZER_API_KEY" \
  -H 'X-Sentinel-Role: operator' \
  -H 'Content-Type: application/json' \
  -d '{"mode":"compare","cases":"k8s-zero-replicas"}'
```

To avoid storing the key in your shell history, read it silently into the
environment first:

```bash
read -rsp 'Analyzer API key: ' SENTINEL_ANALYZER_API_KEY; export SENTINEL_ANALYZER_API_KEY; echo
```

Save the deployment URL, deploy timestamp/commit, `/health` response, and a
redacted GenAI evaluation report as submission evidence. Do not publish the API
key, Gemini key, incident log excerpts containing secrets, or private service
URLs. GenAI requests can consume provider quota or incur charges; review your
provider's current limits before running the full case suite. The offline
deterministic suite is not evidence of live model quality.

## Shut down

When the demo is over, delete the `sentinel-analyzer` service from Render. This
keeps the workspace tidy and avoids unexpected usage if the plan or service
configuration changes later.
