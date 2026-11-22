# Sidebar collections

Activate, Stashed and Archived are mutually exclusive filing states. Filing is
metadata only: it does not move project files, stop runs, delete history or
change provider permissions.

- A project menu moves the actual project and **all** its persisted sessions in
  one database transaction, including sessions outside the loaded sidebar page.
  Empty projects can also move. Project names, colors, stars and IDs are retained.
- A session menu moves that session only. Its folder can consequently appear in
  multiple collections, each showing only the sessions belonging there.
- Moving a session out of an archived folder materializes the siblings' Archived
  state before releasing the folder from Archived. Extracting a session into
  Stashed does not introduce an empty Activate folder.
- Moving a session from Stashed to Archived leaves its stashed parent and siblings
  in place. Moving it to Activate releases the parent while siblings remain Stashed.
- Right-click and overflow menus expose the same two other destinations.
- Whole-project moves have a distinct authenticated `/api/projects/:id/list-state`
  endpoint; session moves use `/api/providers/sessions/:id/list-state`. Both are
  backend scoped by the Hub and enforce ownership. New project filing metadata
  requires a backend restart after deployment; this is never done automatically.

Legacy moves that only filed the loaded session page are not reinterpreted as
whole-project moves: the user's original intent cannot be inferred safely.
