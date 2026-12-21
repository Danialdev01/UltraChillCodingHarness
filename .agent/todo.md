# Todo

<!-- Generated from the app's Tasks. Edit tasks in the app; changes made here are overwritten. -->

Every task of this project, by stage. Attachments are in `.agent/references/todo/<task id>/`.

## Inbox (1)

### Remove the workspace ai sub for team.

<!-- task:955b0ac0-ec33-4325-bd78-bc4520cdcb8f -->
- stage: inbox · status: idle · updated: 2026-12-20T16:43:13.242Z

## Planned (1)

### Fix the task is not running but it says its running.

<!-- task:faa4efee-80c3-4a35-a80f-85f27abe6d15 -->
- stage: planned · status: idle · updated: 2026-12-21T09:55:46.596Z

If the device running the application resource limit is reached. set the status as queued. make it yellow like pause but set it as queued.

References:

- ![ArcoLinux_2026-12-20_11-13-40.png](references/todo/faa4efee-80c3-4a35-a80f-85f27abe6d15/ArcoLinux_2026-12-20_11-13-40.png)

## In progress (3)

### Fix inside the ai provider section the layout is broken.

<!-- task:fee447c4-8a97-416f-9302-ad663fca7010 -->
- stage: in_progress · status: idle · updated: 2026-12-20T23:49:04.606Z

.

References:

- ![ArcoLinux_2026-12-18_15-57-59.png](references/todo/fee447c4-8a97-416f-9302-ad663fca7010/ArcoLinux_2026-12-18_15-57-59.png)

### Make it so that every planned item after done it will be archived.

<!-- task:19957258-a745-4757-a124-7efe9526c619 -->
- stage: in_progress · status: idle · updated: 2026-12-21T00:15:05.568Z

All done item that is draged from the progress to done inside the kanban will have a waiting period of 1 week, then it will be stored inside the system log. it will store the title, description, project name, and when is the task completed. it will store the info in a log file. its for future reference.

### Make it so that the /metrics api function knows everything

<!-- task:24b179c6-4c60-4a99-9e20-cdf1c97cce0e -->
- stage: in_progress · status: idle · updated: 2026-12-21T09:45:21.417Z

I can give the /metrics api to my ai agent for it to debug my system logs and usage. i want it to have all available resources and logs to improve the quality of the application. I want it to have the production data. But all of it is mostly read only for now.

## In review (0)

_Nothing here._

## Done (40)

### Fix unclear what happend

<!-- task:ffb381e4-1d7d-4037-baa4-99a80e88686b -->
- stage: done · status: idle · updated: 2026-12-20T15:34:54.522Z

From the image, it looks like inside the main chat section the ultrabrain is done but at the sidebar it says paused ? make sure to indicate or mention any running processes.

References:

- ![ArcoLinux_2026-12-15_16-42-11.png](references/todo/ffb381e4-1d7d-4037-baa4-99a80e88686b/ArcoLinux_2026-12-15_16-42-11.png)

### redesign the Session starter section.

<!-- task:7056a5f6-df1b-4199-b11f-48ec5fde6553 -->
- stage: done · status: idle · updated: 2026-12-20T15:34:56.622Z

make it so that its divided by Starter Time. So for each starter time the user will choose the time then there is a select option for the day of the week then there is a select option on which ai provider should be included.

### fix the chat section says the ai harness reached its limit but it inside the sidebar info chat section says it still have and i checked inside the official claude code web it says it still have.

<!-- task:5dc75908-3ea2-4691-a7ad-6ad383bae4bd -->
- stage: done · status: idle · updated: 2026-12-20T15:34:31.431Z

.

References:

- ![ArcoLinux_2026-12-14_10-56-22.png](references/todo/5dc75908-3ea2-4691-a7ad-6ad383bae4bd/ArcoLinux_2026-12-14_10-56-22.png)

### Fix the main agent is done but the sub agent is still running, but there is no indication that the task is still running.

<!-- task:d34cd6df-c0a0-4200-9fbe-4f9ae9b976ce -->
- stage: done · status: idle · updated: 2026-12-20T15:34:52.220Z

.

References:

- ![ArcoLinux_2026-12-15_16-34-02.png](references/todo/d34cd6df-c0a0-4200-9fbe-4f9ae9b976ce/ArcoLinux_2026-12-15_16-34-02.png)

### AI Agent limit

<!-- task:12445558-5762-43fb-bf51-11ed4201f6bf -->
- stage: done · status: idle · updated: 2026-12-20T15:34:37.034Z

Fix when the session limit hit it gave me multiple type of select option. I want it so that for example if my claude code hits the session limit, I will have the option to choose to reshedule or continue use codex or use the openrouter. if my other claude code sub is available then it will auto continue using my other claude code sub. For example if my current session is running sub agents then it will ask the new session to recreate the sub agents or for example if codex cannot use sonnet then codex will use sonnet aquavilant like sol.   

Make it so that if i have multiple account, if the first account hit the limit then it will first it will check is the second account available, if yes then it will continue use the second account.

References:

- ![ArcoLinux_2026-12-15_16-30-36.png](references/todo/12445558-5762-43fb-bf51-11ed4201f6bf/ArcoLinux_2026-12-15_16-30-36.png)
- ![ArcoLinux_2026-12-15_16-29-49.png](references/todo/12445558-5762-43fb-bf51-11ed4201f6bf/ArcoLinux_2026-12-15_16-29-49.png)

### fix when i send the first time it stops after 1s but after sending the second time it starts the task.

<!-- task:86a761c7-f20d-4e64-a08a-28ca1fa155f8 -->
- stage: done · status: idle · updated: 2026-12-20T15:34:34.261Z

.

References:

- ![ArcoLinux_2026-12-14_11-00-46.png](references/todo/86a761c7-f20d-4e64-a08a-28ca1fa155f8/ArcoLinux_2026-12-14_11-00-46.png)

### AI Agent database control

<!-- task:567ceb94-354b-439b-87a5-faa1b084e755 -->
- stage: done · status: idle · updated: 2026-12-10T03:17:19.236Z

Make it so that all of the ai agent session can create sql to CRUD using the database info. So the AI will create the sql command then the user will be prompt of the sql command to approve it. The ai will have context on what database is available to use on the workspace based on the database connection section. the ai doesnt have the credentials of the database but it will use the mcp to talk to the database using the credentials stored inside the application from the database connection section.

### Sub agent harness limit

<!-- task:d8055a09-483c-47a4-9c73-d0ec8895a52a -->
- stage: done · status: idle · updated: 2026-12-13T12:55:43.569Z

If before this the session have created a sub agent using a spesific ai harness like codex but the codex subscription hits its limit, then switch to claude code then it cannot run the ai agent, the new harness will read the content of the prev sub agent and clone it using available model inside the claude code harness. make this work if its switched too(claude code limit hit and continue using codex).   

Make sure the system prevent creating duplicate ai agents. And make sure the system create AI sub agent optimized for the task, for example if the sub agent is for file searching or following code instructure then dont use large models, use cheap models like sol or sonnet. but if its for researching or debugging use the existing type or higher.   

Make sure to always use the subscription harness first. If you want to create sub agents using openrouter or anonrouter make sure the prompt says directly or its the only way to complete the task.

References:

- ![ArcoLinux_2026-12-13_10-50-34.png](references/todo/d8055a09-483c-47a4-9c73-d0ec8895a52a/ArcoLinux_2026-12-13_10-50-34.png)

### Make sure the /list command also include the files for the task selected.

<!-- task:f8f164f9-e7a9-4f68-8a5b-bbecf8f3464c -->
- stage: done · status: idle · updated: 2026-12-13T12:55:42.119Z

.

### Inside my account ai provider section, create a cron shedule to activate my account session timer for the session limit reset time.

<!-- task:157aab30-2d6f-416a-b15d-e14c2876d902 -->
- stage: done · status: idle · updated: 2026-12-13T12:55:33.200Z

.

### Make it so that the bars turn orange if it hit the limit based on the admin set, red if it uses 100% of the available resource.

<!-- task:b5bd3b19-f134-469d-bcca-5c5417d47fa5 -->
- stage: done · status: idle · updated: 2026-12-13T12:55:40.486Z

.

References:

- ![ArcoLinux_2026-12-12_08-05-22.png](references/todo/b5bd3b19-f134-469d-bcca-5c5417d47fa5/ArcoLinux_2026-12-12_08-05-22.png)

### Fix for the codex sub usage, it doesnt live update the context window usage.

<!-- task:d48a71c6-528e-45e8-b71d-ab46ab822013 -->
- stage: done · status: idle · updated: 2026-12-13T12:55:37.894Z

.

References:

- ![ArcoLinux_2026-12-10_12-47-59.png](references/todo/d48a71c6-528e-45e8-b71d-ab46ab822013/ArcoLinux_2026-12-10_12-47-59.png)

### fix for codex it didnt auto compress context window

<!-- task:db209557-d821-4b60-8258-8cadae5f440b -->
- stage: done · status: idle · updated: 2026-12-13T12:55:36.252Z

.

References:

- ![ArcoLinux_2026-12-10_11-15-24.png](references/todo/db209557-d821-4b60-8258-8cadae5f440b/ArcoLinux_2026-12-10_11-15-24.png)

### Create a button select option infront of items inside the /task inbox section like linear.

<!-- task:02c9fa55-5cd7-49c1-a469-c7e08f1d227a -->
- stage: done · status: idle · updated: 2026-12-13T12:55:34.727Z

.

### remove the error when i handover "Claude Code, on the account taking over, wrote this brief: OMP could not write it: 404 google/gemini-2.5-flash is no longer available on OpenRouter: no provider serv"

<!-- task:10c3da58-31fd-425b-9980-2b4bc90e0fe2 -->
- stage: done · status: idle · updated: 2026-12-13T12:55:31.621Z

.

### Add task manager for each ai agent task. make sure the task is agent is not stuck in a loop.

<!-- task:8f1c5f09-007d-4928-8219-48ad898352e0 -->
- stage: done · status: idle · updated: 2026-12-13T12:55:30.205Z

.

### fix "The switch did not happen: this thread already runs on that account", make it so that if it hits the limit it will auto handover to the other claude account.

<!-- task:187e3112-8cea-48d9-98fe-2c17237c31df -->
- stage: done · status: idle · updated: 2026-12-13T12:55:28.621Z

.

### I dont understand what it means by queue.

<!-- task:a4199ce3-e046-4054-8a43-62f564c45b14 -->
- stage: done · status: idle · updated: 2026-12-13T12:55:25.334Z

if the it hit the cpu and ram resource and it is waiting then mention it, now i dont understand why its not running the task.

References:

- ![ArcoLinux_2026-12-10_10-39-43.png](references/todo/a4199ce3-e046-4054-8a43-62f564c45b14/ArcoLinux_2026-12-10_10-39-43.png)

### Make it so that the system will have a cronjob everyday to store stats info

<!-- task:7f9550fc-5c0e-49e0-8d2d-7530521b2bc1 -->
- stage: done · status: idle · updated: 2026-12-10T03:17:14.053Z

- Every day it will store the today ai usage(what model, token, project info, session info, time spent). 
- This is for storing user stats for future an AI reference. 
- This data is going to be stored inside the application and the application will display it at the usage section for admin and user. separate each user files for their stats and meta data.

### https://github.com/cloudflare/oxlint-config

<!-- task:2ed6b052-d401-4562-a263-c5779e43cb8e -->
- stage: done · status: idle · updated: 2026-12-10T03:17:11.085Z

.

### https://github.com/mattpocock/skills/tree/main/skills/engineering/improve-codebase-architecture

<!-- task:b0760fc0-bb17-45a2-9ad8-d001e279d371 -->
- stage: done · status: idle · updated: 2026-12-10T03:17:12.541Z

.

### Refer openrouter metrics to show the ai usage.

<!-- task:b513d8f9-75f5-40c9-a227-fe04166b55fe -->
- stage: done · status: idle · updated: 2026-12-10T03:17:04.341Z

.

References:

- ![ArcoLinux_2026-12-07_19-41-55.png](references/todo/b513d8f9-75f5-40c9-a227-fe04166b55fe/ArcoLinux_2026-12-07_19-41-55.png)

### Make sure for the /queue command, it also include the attachments for each task on each task ran.

<!-- task:d451a105-39df-4958-9296-2a78d984cf0d -->
- stage: done · status: idle · updated: 2026-12-10T03:17:09.798Z

.

### Create a API access with API key so that my other app can CRUD.

<!-- task:5cd96110-c5c2-421d-b7cf-51a6f1147e0a -->
- stage: done · status: idle · updated: 2026-12-10T03:17:07.647Z

.

### Create a button to clear the ./agent/browser/shots/ images and .attachments resources folder.

<!-- task:387b7eb8-13cb-4a46-819a-d4d56d140b4e -->
- stage: done · status: idle · updated: 2026-12-10T03:17:06.480Z

.

### Fix above the chat section progress

<!-- task:012cd184-84bc-43d6-8641-9df37b7a4bda -->
- stage: done · status: idle · updated: 2026-12-06T06:53:42.341Z

move the "Progress 3/5· next: 4. Tests (providers isolation, decide auto refusal, choices blocker, agent brief account)" above the "Reticulating…(3m 56s · ↓ \~4.7k tokens)·Running`mkdir -p packages/node-link/node_modules/@ucch packages/wor…`1m 28s4 files edited·27 commands·2 files read"

### Add function to share member files only. the view is like a gdrive but with website and output preview.

<!-- task:3f6e235b-2d61-4dd3-976f-2be4c8332a85 -->
- stage: done · status: idle · updated: 2026-12-10T03:16:58.104Z

.

### /plan function

<!-- task:1c0c8356-351c-4e8d-b666-dfb19c3adcb7 -->
- stage: done · status: idle · updated: 2026-12-06T06:53:45.730Z

Make sure the /plan inside the chat section really plans and ask questions.

### Search project in modal

<!-- task:e8b4b243-b3c9-40eb-b47c-2fe9e07863d5 -->
- stage: done · status: idle · updated: 2026-12-06T06:53:47.167Z

Make sure inside the New session modal there is a search input for the project select option

### Fix the AI usage graph

<!-- task:e4970834-a4d2-48b4-a9b5-65e93850d2c6 -->
- stage: done · status: idle · updated: 2026-12-07T03:31:08.947Z

the issue is that even some models that have 0 but have their line the same as the used models. make sure the graph is based on the actual numbers.

References:

- ![ArcoLinux_2026-12-06_15-42-34.png](references/todo/e4970834-a4d2-48b4-a9b5-65e93850d2c6/ArcoLinux_2026-12-06_15-42-34.png)

### Fix when i switch urls or go to another tab, the currently running session just vanishes.

<!-- task:9fb3067a-08a9-4b0d-a024-b3ba1a00bb00 -->
- stage: done · status: idle · updated: 2026-12-09T01:20:08.650Z

.

### Add a preference setting to set when should the ai auto handoff the context

<!-- task:7bf4607f-99d0-44ff-97de-fe12e07c3ff9 -->
- stage: done · status: idle · updated: 2026-12-07T03:31:07.204Z

.

### Add context window and session limit indicator for session based workspace too

<!-- task:dec337ba-04cf-4e7a-b7fb-ba1b7b3992b0 -->
- stage: done · status: idle · updated: 2026-12-06T07:00:12.040Z

.

### Remove the browser button item indicator inside the chat info element bellow the preview button.

<!-- task:e755c523-6fcf-46ea-a079-8df70ad858db -->
- stage: done · status: idle · updated: 2026-12-06T07:00:10.366Z

.

### create a /list command that list all of the plans that is pending for the current project inside the chat section

<!-- task:94c5c284-de19-4c42-927f-5330f3e834bd -->
- stage: done · status: idle · updated: 2026-12-06T06:53:48.842Z

.

### Global Task

<!-- task:9daca284-0f9c-4e3b-92c1-7b39870ef35c -->
- stage: done · status: idle · updated: 2026-12-06T06:53:57.555Z

Even if i am inside a workspace with no project, i want the ability to create todo and select workspace and project for my new task. But it will give priority at the top for the current workspace project. Make sure to also mention the workspace where the project is from because maybe it have same name but from different workspace

### Add multi select to run in one session inside the planned section

<!-- task:eb2695fc-10de-434e-a29f-9fd3839ab6a0 -->
- stage: done · status: idle · updated: 2026-12-06T06:53:50.395Z

.

### Add multi select inside the /task inbox section

<!-- task:1248a84a-3704-4698-9a60-1c97a8bb4278 -->
- stage: done · status: idle · updated: 2026-12-06T06:53:55.857Z

.

### Add a word and excel previewer and editor inside the file editor section.

<!-- task:31937248-6485-40e3-baf7-8aa1f262475f -->
- stage: done · status: idle · updated: 2026-12-06T06:53:54.212Z

.

### Add ability to adjust size of the file tree section

<!-- task:5a282bf0-b82b-4f80-9bf9-5479e6ce965e -->
- stage: done · status: idle · updated: 2026-12-06T06:53:52.218Z

when the user open the file tree section it always stick to the default size but the user can make it wider up to 40% more and the min is the default. if the user slide it to the default size it just stick to place until the user resize it later.

## Canceled (0)

_Nothing here._
