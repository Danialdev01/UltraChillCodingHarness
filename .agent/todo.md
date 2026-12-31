# Todo

<!-- Generated from the app's Tasks. Edit tasks in the app; changes made here are overwritten. -->

Every task of this project, by stage. Attachments are in `.agent/references/todo/<task id>/`.

## Inbox (0)

_Nothing here._

## Planned (1)

### Device name

<!-- task:18533a40-5ad7-40d5-8c4c-2d8d10fe38ab -->
- stage: planned · status: idle · updated: 2026-12-31T04:56:34.291Z

Make sure the session item replace "Cloud" with the real server name that the session is running on.

References:

- ![ArcoLinux_2026-12-31_12-14-47.png](references/todo/18533a40-5ad7-40d5-8c4c-2d8d10fe38ab/ArcoLinux_2026-12-31_12-14-47.png)
- ![ArcoLinux_2026-12-31_12-14-26.png](references/todo/18533a40-5ad7-40d5-8c4c-2d8d10fe38ab/ArcoLinux_2026-12-31_12-14-26.png)

## In progress (0)

_Nothing here._

## In review (0)

_Nothing here._

## Done (18)

### Update the sidebar item

<!-- task:3d40e979-728e-4c14-bf32-50ccf67ab93c -->
- stage: done · status: idle · updated: 2026-12-24T09:06:23.791Z

Remove the CC/CX/{harnness type} beside the icon.  
replace the branch indicator into device indicator. there is 3 types. Cloud, Hybrid, or {Device name}(Native). refer the example.

References:

- ![ArcoLinux_2026-12-22_19-13-48.png](references/todo/3d40e979-728e-4c14-bf32-50ccf67ab93c/ArcoLinux_2026-12-22_19-13-48.png)
- ![ArcoLinux_2026-12-22_19-16-09.png](references/todo/3d40e979-728e-4c14-bf32-50ccf67ab93c/ArcoLinux_2026-12-22_19-16-09.png)

### Performance increase

<!-- task:1050a364-2fc5-46c0-9da5-25bec502c21b -->
- stage: done · status: idle · updated: 2026-12-29T16:23:00.944Z

"T3 Code across machines: ELI5 and technical guide

Dec 29, 2026 · @danial

ELI5: the simple version

T3 Code is a remote control for coding robots. The robots are tools you already have, such as Claude Code or Codex. T3 Code gives you one screen to boss them around.

Imagine each computer you own is a workshop. It has its own robots, tools and copy of the project.

• Your laptop is a workshop at home. When you close the lid, the lights go off and work stops.

• Your VPS is a workshop in another city that never closes.

• Your phone is only a remote control. No robots live in it.

How does the remote reach a faraway workshop? You need a road. T3 Code has four:

• T3 Connect: sign in to the same account on both ends and the road appears. This is the easiest one.

• Home Wi-Fi: scan a code when both devices are in the same house.

• Tailscale: a private road only your own devices can use.

• SSH: the classic key to a server, used from the desktop app.

How do workshops share work? There are three ways:

• You choose. You tell the VPS workshop to do a job. Your remote can also pick the least busy workshop for you.

• A robot asks another workshop for help. The laptop robot says “please run the tests over there”, then gets the answer back. You must first connect the two workshops with a link.

• The whole job moves. You say “move this to my VPS”. The chat and unfinished code travel there, and you can shut the laptop.

⚠️ When a robot asks for help, it sends only a note, not your unfinished code. If the helper needs that code, push it to Git first or move the whole job.

One thing it does not do: it does not glue your computers into one giant computer. Each job runs in one workshop at a time.

Technical explanation

T3 Code is a control layer over agent CLIs, not an agent itself. Each machine that runs work is an environment: one T3 server plus the files, credentials, terminals and history it owns. Every web, desktop or mobile app is a client of one or more environments.

\[widget\]

Two separate connections matter. A client connection lets you drive a machine. A peer link lets an agent on one machine start work on another. Seeing both machines in your app does not mean their agents can reach each other.

The route changes only how a client reaches the server. Execution stays in the environment that owns the workspace (remote architecture).

Connection routes

T3 Connect suits most setups. Tailscale suits people who want no T3 account in the path.

Route	How it works	Set up on the host	Watch for

T3 Connect	The T3 relay brokers sign-in. Traffic then goes through a Cloudflare tunnel to the host, not through the relay.	t3 up or t3 connect	Free for 3 host machines. A paid T3 Chat account raises that to 10 (Pro) or 100 (Premier).

LAN	Direct connection after a one-time code or QR.	t3 up --lan, then t3 pair	Plain HTTP. The hosted web app needs HTTPS, so use the desktop or mobile app.

Tailscale	Tailscale Serve publishes the server over HTTPS inside your tailnet.	t3 pair --tailscale	Both devices must be on the tailnet, with MagicDNS and HTTPS certificates on.

SSH	The desktop app installs a runtime in \~/.t3/runtime, starts or reuses a server, and forwards its port.	None beyond SSH access	Linux or Apple Silicon macOS hosts. Agent CLIs must be on the login shell’s PATH.

One host can have several routes. T3 Code reconnects on the last one that worked, then moves to a higher-priority route once that is connected.

Set up a VPS

1.  Log in to the VPS as a normal user, never root. Install T3 Code:

    curl -fsSL [https://t3.codes/install.sh](https://t3.codes/install.sh) | sh

2.  Install and sign in to at least one agent on the VPS, for example with claude auth login or codex login. Sign-ins on your laptop do not carry over.

3.  Clone your repository there. Add any .env files by hand.

4.  Run t3 up. It sets up remote access and a background service that keeps running after you log out.

5.  Open the printed link and sign in. Use the same account in your phone or desktop app, and the VPS appears.

6.  Run t3 status to check how other devices reach it.

If t3 service status reports linger-disabled, run sudo loginctl enable-linger "$(id -un)" and retry. Without lingering, the service cannot survive logout.

Security

• Pairing codes are passwords. Anyone who redeems one can control the machine within that code’s scopes.

• New threads default to Full access. Agents then run commands without asking, with the rights of the VPS user. Change this in Settings → Threads.

• Any device on your T3 Connect account can connect by default. Turn on Require approval for new devices on the host to stop that.

• The relay is a trusted broker. It never sees session tokens, but its signing key is part of the trust chain. Device approval reduces that reliance.

• Revoke access in Settings → Sharing &amp; access.

Details: remote access, background service, T3 Connect internals.

Ways to share work between machines

Method	Who decides	What travels	Needs a peer link

Start a thread on a chosen machine	You	Your prompt	No

Load balancing	The web or desktop app	Your prompt	No

Delegate a task	An agent	The task text only	Yes

Move a thread	You confirm, or an agent asks	Conversation, unpushed commits, uncommitted edits, new files	Yes

Workflow step (Labs feature)	Your TypeScript script	The step’s prompt	Yes, for steps on another machine

Load balancing picks one host for each new thread in a project both machines share. It scores CPU count, idle CPU, free memory and your preference setting. It skips machines at 95% CPU or with 5% or less memory free. It does not split a running thread (source).

Link two machines

1.  Update T3 Code on both machines.

2.  On the VPS, create a pairing code with t3 pair.

3.  On the laptop, run the command below, or use Settings → Environments → Linked environments → Link.

    t3 environment link &lt;vps-address&gt; --pairing-code &lt;code&gt; --access auto-accept-edits

4.  Run t3 environment list to check that the VPS answers.

Use the VPS’s Tailscale HTTPS or T3 Connect address. Links refuse plain HTTP to a public IP address, because the credentials would travel unencrypted.

Links are one-way and do not chain: A to B and B to C does not give A access to C. They expire after 30 days without use.

Access levels are read-only, approval-required (the default), auto-accept-edits, auto and full-access. A delegated agent gets the lower of the link’s level and its parent thread’s mode.

What happens when an agent delegates

You can ask in plain words: “Delegate the integration tests to my VPS and report back.”

1.  The laptop agent calls the delegate\_task tool with the VPS’s environment ID.

2.  The laptop server finds the VPS project with the same Git repository. If none or several match, the call fails and asks for a project ID.

3.  It calls the VPS’s /mcp endpoint over the link and starts an ordinary thread there. The same provider and model are used unless the agent names others.

4.  The VPS agent works with the VPS’s own files, tools and sign-ins. You can watch it live from the laptop, read-only.

5.  The laptop server follows the thread. If the VPS drops off, it retries with waits of up to 5 minutes, and it resumes following after a restart.

6.  When the task ends, the result wakes the laptop agent. If the VPS agent has a question, that is passed back too.

By default the task runs in the VPS’s main project folder. With isolation: "worktree" it gets a separate checkout from the remote’s default branch. Neither includes your laptop’s unpushed work (source).

Move a whole thread

Choose Continue on another machine from an idle thread’s menu, or tell the agent “move this to my VPS” and confirm the card. A Git project continues in a new worktree on the VPS, and the laptop copy becomes read-only.

• Ignored files such as .env stay behind.

• Moves over 50 MB need the branch pushed first.

• Running subagents must finish or be stopped first.

• Scheduled tasks for that thread must be recreated on the new machine.

Which method to use

• You are shutting the laptop: move the thread. The delegating agent lives on the laptop, so it cannot act on results while the laptop is asleep.

• Heavy tests or builds: push your branch, then delegate and name the branch in the task.

• Parallel features: start one thread per machine or worktree, then merge through Git.

• Scripts or other agents: run t3 thread start on the VPS, or connect an outside agent over MCP.

Limits

• Machines do not pool CPU, memory or files. Git is how code gets back together.

• Each machine needs its own agent sign-ins, dependencies and secrets.

• A sleeping or offline host cannot run work.

Sources

This guide is based on the T3 Code documentation and source code on the main branch as of 28 December 2026. The latest stable version was v0.1.18. Nothing was tested on live machines.

• Remote access guide

• Subagents and delegation

• Permission modes

• Workflows

• Install guide

• CLI reference

• FAQ

• Architecture"

Based on t3code and t3code connect, make my integration with other vps and native devices the same or better than t3code. create a sub agent for research and planning and another as a technical review and solutions architect that checks the integration plan. 

I want to create a docmentation/plan/[plan17.md](http://plan17.md) to improve the connection and deligation integration between the machines.

### inside the sidebar session item preview, add more information

<!-- task:c9495e8c-58a1-4a0f-9583-24b527ecc79a -->
- stage: done · status: idle · updated: 2026-12-29T16:22:59.637Z

- add session creation dueration(how long have the session been active
- remove the "{icon} Personal"
- add "Token spent {token spent}"
- make sure all of the other info is correct and not placeholder

References:

- ![ArcoLinux_2026-12-28_15-33-27.png](references/todo/c9495e8c-58a1-4a0f-9583-24b527ecc79a/ArcoLinux_2026-12-28_15-33-27.png)

### Improve chat output.

<!-- task:593c1d47-76da-40df-888a-2d6a1421ecfb -->
- stage: done · status: idle · updated: 2026-12-29T16:22:56.595Z

for the chat section remember to "Write in plain langguage (ISO 24495-1:2023): main point first, short sentences, familiar words, easy-to-find structure, technical choices explain concretely, and no detail the user doesn't need."

### I want the ability to preview videos inside the code editor section.

<!-- task:6e358947-56e1-49a3-8fe8-8cfa69b6862f -->
- stage: done · status: idle · updated: 2026-12-29T16:22:48.188Z

.

### I want the ability to download any files.

<!-- task:cb62edbc-0094-489d-81b8-00b903069c2b -->
- stage: done · status: idle · updated: 2026-12-29T16:22:49.578Z

.

References:

- ![ArcoLinux_2026-12-24_17-35-43.png](references/todo/cb62edbc-0094-489d-81b8-00b903069c2b/ArcoLinux_2026-12-24_17-35-43.png)
- ![ArcoLinux_2026-12-24_17-35-30.png](references/todo/cb62edbc-0094-489d-81b8-00b903069c2b/ArcoLinux_2026-12-24_17-35-30.png)

### Remove the workspace ai sub for team.

<!-- task:955b0ac0-ec33-4325-bd78-bc4520cdcb8f -->
- stage: done · status: idle · updated: 2026-12-24T09:06:22.207Z

.

### Fix the task is not running but it says its running.

<!-- task:faa4efee-80c3-4a35-a80f-85f27abe6d15 -->
- stage: done · status: idle · updated: 2026-12-24T09:06:20.572Z

If the device running the application resource limit is reached. set the status as queued. make it yellow like pause but set it as queued.

References:

- ![ArcoLinux_2026-12-20_11-13-40.png](references/todo/faa4efee-80c3-4a35-a80f-85f27abe6d15/ArcoLinux_2026-12-20_11-13-40.png)

### Make it so that the /metrics api function knows everything

<!-- task:24b179c6-4c60-4a99-9e20-cdf1c97cce0e -->
- stage: done · status: idle · updated: 2026-12-24T09:06:19.040Z

I can give the /metrics api to my ai agent for it to debug my system logs and usage. i want it to have all available resources and logs to improve the quality of the application. I want it to have the production data. But all of it is mostly read only for now.

### Make it so that every planned item after done it will be archived.

<!-- task:19957258-a745-4757-a124-7efe9526c619 -->
- stage: done · status: idle · updated: 2026-12-24T09:06:17.687Z

All done item that is draged from the progress to done inside the kanban will have a waiting period of 1 week, then it will be stored inside the system log. it will store the title, description, project name, and when is the task completed. it will store the info in a log file. its for future reference.

### Fix inside the ai provider section the layout is broken.

<!-- task:fee447c4-8a97-416f-9302-ad663fca7010 -->
- stage: done · status: idle · updated: 2026-12-24T09:06:16.023Z

.

References:

- ![ArcoLinux_2026-12-18_15-57-59.png](references/todo/fee447c4-8a97-416f-9302-ad663fca7010/ArcoLinux_2026-12-18_15-57-59.png)

### inside the /task/planned page, for the planned item, make it so that i can multi select items then i can set when will they start create new session and complete the tasks.

<!-- task:5adbfcc4-41cc-4f31-a99b-61142debbefd -->
- stage: done · status: idle · updated: 2026-12-30T05:23:18.395Z

.

### Make it so that i can add tags and skills commands in the planning phase before the tasks is running inside the new task modal.

<!-- task:dfd996af-1980-4e58-a014-7435776225e9 -->
- stage: done · status: idle · updated: 2026-12-30T05:23:18.449Z

.

### Make sure to prevent this error.

<!-- task:1dd09d55-b069-428d-b432-2d3181cc475a -->
- stage: done · status: idle · updated: 2026-12-30T05:43:48.433Z

the application is using too much ram and the handover is stuck.

References:

- ![Capture.PNG](references/todo/1dd09d55-b069-428d-b432-2d3181cc475a/Capture.PNG)

### Make sure the tasks inside the tasks kanban is moved automaticly to the done section if the session that ran them is settled.

<!-- task:6bdac723-2e26-42d3-adff-697a6e678cf0 -->
- stage: done · status: idle · updated: 2026-12-30T05:43:48.495Z

.

### Make it so that in mobile view the items select option at the top right is not too big

<!-- task:0c55319f-ae09-413d-a83f-c8afc37d5c70 -->
- stage: done · status: idle · updated: 2026-12-30T05:43:48.529Z

Make the select option look professional and modern like the others.

References:

- ![Screenshot_2026-12-30-00-29-43-33_40deb401b9ffe8e1df2f1cc5ba480b12.jpg](references/todo/0c55319f-ae09-413d-a83f-c8afc37d5c70/Screenshot_2026-12-30-00-29-43-33_40deb401b9ffe8e1df2f1cc5ba480b12.jpg)
- ![Screenshot_2026-12-30-00-29-38-91_40deb401b9ffe8e1df2f1cc5ba480b12.jpg](references/todo/0c55319f-ae09-413d-a83f-c8afc37d5c70/Screenshot_2026-12-30-00-29-38-91_40deb401b9ffe8e1df2f1cc5ba480b12.jpg)

### Input prompt

<!-- task:d5cb3a8c-25ba-4f3e-86b4-ebd68acb9f50 -->
- stage: done · status: idle · updated: 2026-12-30T05:43:48.557Z

If a session needs user input for approving plan, answering question or any other user related task, it will change running to "Enquiry" yellow text

References:

- ![ArcoLinux_2026-12-30_08-17-02.png](references/todo/d5cb3a8c-25ba-4f3e-86b4-ebd68acb9f50/ArcoLinux_2026-12-30_08-17-02.png)

### minor polish

<!-- task:4d477243-dc43-4a92-b912-60f75881ee54 -->
- stage: done · status: idle · updated: 2026-12-30T10:06:10.597Z

Remove the bottom "View new created task" and at the reference, add function to preview the image. display the images, document files, urls into cards view at the reference. for video urls like youtube, tiktok, fb or instagram when the user click on the link it will open a preview sidebar for the content.

References:

- ![ArcoLinux_2026-12-30_08-19-40.png](references/todo/4d477243-dc43-4a92-b912-60f75881ee54/ArcoLinux_2026-12-30_08-19-40.png)
- ![ArcoLinux_2026-12-30_08-20-07.png](references/todo/4d477243-dc43-4a92-b912-60f75881ee54/ArcoLinux_2026-12-30_08-20-07.png)

## Canceled (0)

_Nothing here._
