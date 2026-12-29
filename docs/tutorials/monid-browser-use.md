# Fill a web form with Browser Use through Monid

Monid gives an agent access to data providers with one API key. Browser Use
through Monid is priced by usage: what a call costs is known only after it has
run. This walkthrough gives an AgentRun agent one Browser Use tool for a task
that needs a browser: filling in a form and submitting it. Reading a public
page needs none of this: web search and fetch are built in (`web_search` and
`web_fetch`). You need an AgentRun server with a model configured and a Monid
key. [Monid docs](https://docs.monid.ai)

## 1. Give AgentRun your key

Set `MONID_API_KEY` in the environment that starts AgentRun, or paste it in the
console under **Settings → API Keys**, which shows where the key comes from.
The server needs the key to look up and pin the endpoint when you save the
grant, so set it before saving the agent.

## 2. Grant Browser Use to an agent

In the console, create an agent. In its **Tools** step, under **monid · paid
endpoints**, enter `monid:browseruse/agent/run`, choose **Grant**, and save the
agent. This grants the `/agent/run` endpoint of the `browseruse` provider, in the
same Tools step as in
[Connect Composio tools and triggers](composio.md). Keep the tool set to ask so
you can review the task before sending it.

Saving shows this warning. It is expected for an endpoint priced by usage:

> monid:browseruse/agent/run is priced by usage: monid can't cap what it
> charges, so a call can cost more than its estimate and more than the run's
> cap allows.

## 3. Run a form task

Start a run with the following message. The form is a public test form that
echoes what it was sent; replace the task text to fill in another form, and
keep the task to one form: AgentRun waits up to 150 s for the call, then asks
it to stop.

> Call `monid__browseruse__agent__run` once with the input below and return the
> customer name and size from its output. If the tool reports an error, report
> it and stop.

```json
{
  "body": {
    "task": "Open https://httpbin.org/forms/post, type Ada Lovelace as the customer name, choose the Medium size, submit the form, and return the customer name and size the page shows after it is submitted.",
    "maxCostUsd": 2
  }
}
```

Keep `maxCostUsd` in the input: it bounds Browser Use's model and search
spend. Browser time and proxy traffic are billed on top of it, so the charge
can pass it, and AgentRun books what Monid says the call charged. When the tool
asks for approval, check the task and this field, then approve the call.
AgentRun returns the tool's output, or its error, to the agent. Read the
agent's reply in the run.
