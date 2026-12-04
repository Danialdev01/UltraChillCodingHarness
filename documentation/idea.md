## non priority

- create function for add function to add android and ios emulators
- add shortcut for creating files and folders inside the file tree section. - shift + f = folder, shift + f + n = file.
- add inbox section for all of the tasks(like linear) then it will run the tasks on the timing based on the token limit.
- Design system

  - create a toggle to set the ai to designer mode so that the ai can design posters or web like figma and claude design.
  - the design section the user can also edit the design and add shapes and layouts. [open-design.ai](https://open-design.ai/)
- user management

  - make sure when the user prompt the ai inside any of the chat section or any session usage, it will use the user's own subcription.
  - inside the /setting/users, add function to relate user to a workspace. give spesific permission to workspace.
  - inside the /setting/users, add function to create one time register for user can set their username and password.
- loadbalancing

  - create function for s3 bucket storage for the code storage or backup
- monitoring

  - add monitoring section for monitor system vps or website statistics.

## UI UX

- inside every empty section create a button to add a new item for the section.

## Important

- create view for proper git tree managment view. I want the ability for the person to review changes, comment changes, merge changes, review pr and more.
  - the user can type # and see related pr and refer it as needed to give ai agents context or to close any opened pr. on hover the #{pr hash} the user can see the info of the pr and is it open or closed
- make sure the ai agent still have the context of the ongoing task if the application crash or the ai model reached its token limit.

## Test

- Ready todo tasks

<!-- - if the user mention visualizer then it will create a interactive visual application inside the chat section using basic javascript.  -->

<!-- - create function to draw or crop uploaded images inside the chat section. -->

<!-- - create function for the user to enable spesific php versions. -->

- for every changes made, make the AI screenshot the changes and display in the pr. create a document or review for the human to approve before merge.

<!-- - inside the chat section, inside desktop view replace the context indicator from bar to round progress bar like inside the mobile view, and when i click the progress bar it will show a hand icon to create a handover document to fix the bloat context issue. remove the clear context function for a session. if the session context is full then the system will create a handover document to reduce the context. make sure the context is not over 55%. -->

- ask fable to implement the multiple vps for hosting this application. how is the subcription going to be managed like?
- test function for the user to install sub system inside different vpses so that the user can loadbalance the agents and hosting.

### Fix

- fix the claude code sub limit sometimes cannot show. - create cron to check sub usage.
- fix when user drag file inside the resource workspace section it doesnt upload it inside the workspace.

### Integration

- integrate linear to see issues.

### Skills

- integrate skills function
- create a skills management section

<!-- - make sure to ask the user to select model and harness to continue using other ai model if the primary model hit their limit. or set time to run and continue the task using the same subscription. -->
