"""The Agent Factory as a Kiro Crew app (app.json at the repository root).

  launch.py   the backend entry point Kiro Crew spawns: reads the app's config, then runs this control plane on the
              loopback port it was given — or a setup page until the config is complete and the database can be opened
  edge.py     the door: what the gateway's proxy signs, tickets for the framed dashboard, its session cookie
  routes.py   the app's own routes (status, ticket, entry, agent tools), mounted when settings.edge == "kirocrew"
  tools.py    the agentTools app.json declares, run in this process
  turns.py    not of this process: the app's route inside the gateway (backend.hooks), which runs the control
              plane's own questions as agent turns

Nothing here is loaded behind CloudFront: there, settings.edge is "cloudfront" and the routes are not mounted.
"""
