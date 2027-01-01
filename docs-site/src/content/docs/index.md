---
title: Shepherd
description: Documentation for Shepherd — interactive mission control for Claude Code agents.
template: splash
banner:
  content: |
    <strong>Shepherd 2.13 is here</strong>: queue tasks until there's room, hand leftover post-merge steps back to the agent, and look back on your year with Shepherd Wrapped. <a href="/releases/2-13/">What's new →</a>
hero:
  tagline: Interactive mission control for fleets of Claude Code agents.
  actions:
    - text: Getting started
      link: /getting-started/
      icon: right-arrow
    - text: View on GitHub
      link: https://github.com/erwins-enkel/shepherd
      icon: external
      variant: minimal
---

Shepherd runs sessions, drains backlogs into pull requests, and keeps a human in
the loop where it matters — a single mission control for fleets of Claude Code
agents.

## Start here

- **[What's new in 2.13](/releases/2-13/)**: queued starts, post-merge steps that go back to the
  agent, issues in other repositories and experimental support for Entire (pull requests only) —
  plus Shepherd Wrapped and the rest of 2.12.
- **[What's new in 2.11](/releases/2-11/)**: the stop gate, protected paths, agents that never
  merge, and Readiness that hardens any repo for unattended runs — plus the highlights since 2.6.
- **[What's new in 2.6](/releases/2-6/)**: schedules, a chat for every session, pull requests
  in Up Next, and a faster loop with a phone UI built for your thumb.
- **[What's new since 2.0](/releases/2-5/)**: the iPhone app, the Operator Assistant, tasks on
  other machines, the shared browser and security hardening.
- **[What's new in 2.0](/releases/2-0/)**: the Mac app, the `shepherd` CLI, Sentry auto-fix,
  CI Watch and the judge.
- **[Getting started](/getting-started/)** — install Shepherd and sign in.
- **[Operating Shepherd](/operating/)** — run it as a service, expose it over
  Tailscale, and deploy code changes.
- **[Shepherd for Android](/android/)** — run the herd from a phone, tablet or foldable.
- **[Authoring an epic](/authoring-epics/)** — structure a GitHub epic Shepherd
  recognizes: native sub-issues, the epic-dag fence, and dependency edges.
- **[Hands-off epics](/hands-off-epics/)** — the automation settings that let an
  epic drain end-to-end, and what still stops it.
- **[Configuration](/reference/configuration/)** — every environment variable.
- **[Concepts & glossary](/reference/glossary/)** — the terms Shepherd uses.
- **[Plugins](/reference/plugins/)** — extend Shepherd with server-side spawn
  hooks, routes, and UI.
- **[External Task API](/reference/external-task-api/)** — queue work over HTTP.
- **[Security](/reference/security/)** — the sandbox membrane and egress firewall.

## Acknowledgements

Shepherd is built on [herdr](https://herdr.dev), the agent multiplexer by
[Can Celik](https://github.com/ogulcancelik) — it owns the real interactive PTYs
that every Shepherd session runs in, and without it this whole project wouldn't
be possible. Thank you, Can.
