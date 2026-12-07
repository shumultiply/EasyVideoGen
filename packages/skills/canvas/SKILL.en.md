---
name: canvas
description: EasyVideoGen Canvas Operations Manual. Use canvas tools to create, switch, and rename canvases; add, move, rename, connect, and delete nodes; automatically arrange the entire canvas; adjust the viewport; and invoke functions registered by nodes. Use when the user requests operating the current canvas or building a node workflow.
metadata:
  version: "2.1.0"
  displayName: Canvas Operations Manual
  author: EasyVideoGen
---

# Canvas Operations Manual

Control the currently active canvas using the enabled “Canvas Operations” tools. The tools are available only when a canvas context exists; if tools are unavailable, ask the user to open the target project's canvas and confirm that the tools are enabled. Do not bypass the tools by editing canvas JSON.

## Workflow

1. When the node ID is known, read the target directly; otherwise, use `getCanvas({})` to confirm the active canvas overview, and use `findCanvasNodes` to locate nodes by name, type, or selection state. Use `getCanvas({ include: ["nodeTypes"] })` to query types only when nodes need to be added.
2. Select the operation below according to the user's request and wait for each response before proceeding. Use IDs returned from the previous step in subsequent calls; do not guess IDs, node types, ports, or node functions.
3. Use `getCanvasNodes` to read target fields as needed, and `getCanvasEdges` to query local connections; when node content needs adjustment, use `getNodeTools` to read the description and complete `parameters` of that node function, then invoke it through `nodeTools`.
4. After structural adjustments are complete, call `fitCanvas` as needed to display the result, then use `getCanvasNodes` / `getCanvasEdges` only to verify affected nodes, names, and connections. `arrangeCanvas` already automatically fits the viewport, so do not call `fitCanvas` again. Report only operations actually completed by the tools.



Document links are relative to the current file. Production content, generation authorization, and delivery contracts belong to workflow and the corresponding content skill; this manual only operates the canvas. Locate cross-skill rules through the actual `location` in `available_skills`, and do not invent a specification from a summary.

The notation below means “tool name (parameter object).” Call the corresponding tool directly without wrapping it in an additional `{ name, args }`; only `nodeTools` itself contains `name` and `args` parameters.

## Reading the Canvas

All five read tools support an optional `canvasId`, used to confirm the currently active canvas; it cannot be used to read an inactive canvas. Each response is limited to 64 KiB and does not provide a full-canvas snapshot:

| Tool | Parameters and return value |
| --- | --- |
| `getCanvas` | By default returns `id`, node count, edge count, selection count, and `viewport`. `include: ["canvases"]` queries the canvas list of `{ id, name }`; `include: ["nodeTypes"]` queries `{ type, label }` from `availableNodeTypes`; both list types share pagination, with `limit` defaulting to 30 and capped at 100. |
| `findCanvasNodes` | Filters by `query` (ID or full name), `types` (up to 20 types), and `selectedOnly`; omitting filters lists results with pagination. Returns `nodes` summaries, with name previews limited to 512 characters; `limit` defaults to 30 and is capped at 100. |
| `getCanvasNodes` | `nodeIds` accepts 1–20 IDs per request and does not allow duplicates; `fields` defaults to `label/type/position`, with `ports/data/outputs` also available. `dataKeys` limits the required direct data properties to at most 20; returns a `nodes` projection. |
| `getCanvasEdges` | `nodeIds` is optional and accepts up to 20 IDs; `direction` accepts `incoming/outgoing/both`, defaulting to `both`. Only omitting IDs paginates through all edges. Returns `edges`; `limit` defaults to 100 and is capped at 200. |
| `getNodeTools` | `nodeIds` accepts 1–20 IDs per request and does not allow duplicates; `names` can filter up to 20 complete function names. Returns `nodeTools` (including `nodeId/name/description/parameters`); `limit` defaults to 20 and is capped at 50. Schemas are not truncated; explicitly errors when an individual item is too large. |

For pagination, inspect `hasMore` / `nextCursor`, retain all original query parameters, and replace only `cursor`; node filtering and edge queries scan at most 2,000 items each time. Even when current `nodes` / `edges` are empty, `hasMore: true` means scanning is not complete. `totalNodes` / `totalEdges` are totals for the entire canvas, not the number of filter matches. Do not parse or construct cursors yourself; query again after they expire. `selectedOnly` filters according to the selection state at the time each page is read. User edits may change query results, so do not treat pagination as a frozen snapshot.

A single node's contents may also be large. `getCanvasNodes` uses `path` to select a subpath in the projection, for example `path: ["data", "promptModel"]` or `["outputs", "text", "value"]`, returning the `value` at that path; the first segment can only be one of the six projection fields, and `ports` corresponds to the node's `data.handles`. Arrays and objects use `valueOffset` / `valueLimit` for pagination, defaulting to 0 / 30 and capped at 100 items; strings use `textOffset` / `textLimit` for segmented reading, defaulting to 0 / 1000 and capped at 4000 characters. When `valueOffset` or `textOffset` is greater than 0, `path` must be provided to prevent all projection fields from being offset together. Paths access only own properties and cannot read inherited properties.

`path` supports at most 64 levels, each segment supports at most 256 characters (allowing empty keys in JSON objects), and the total JSON UTF-8 length of the path is capped at 2048 bytes. When the path depth or byte boundary is reached, `pathDepthLimit` / `pathBytesLimit` is returned; do not mistake these markers for fully read content. Overlong keys are marked with `keyTooLong`, and `nextOffset` is provided to continue reading subsequent fields.

Top-level `hasMore/nextCursor` indicates that more nodes have not been returned; retain the original parameters to continue node pagination. Each node's `truncated` indicates that the node's value has not been fully read. When processing any truncated item, query only its node using that item's path and offset, without carrying the original `cursor`; specific rules:

- `text`: continue reading with that item's `path` and `nextOffset` as `textOffset`; `entries`: continue reading with that item's `path` and `nextOffset` as `valueOffset`. The absence of `nextOffset` indicates that the path has reached the end; the marker may still exist because only the latter portion was returned this time.
- `depth/budget`: initiate a new detail query using that item's `path` and narrow the read scope; do not carry the original query's `cursor` when rereading the path.
- `pathDepthLimit/pathBytesLimit/keyTooLong/circular` indicate that complete expansion is not possible. For `keyTooLong`, use the returned `nextOffset` to skip the key and continue reading subsequent fields, but the skipped value is still not obtained; do not repeatedly retry hard limits or treat them as complete content.

Read only the necessary fields of node contents first, then complete them along the path when truncation is found; do not expand this into reading the entire canvas. Pass existing text file paths to file-reading tools; when verifying the full text, include both already-read segments and continued-read segments.

Process global tasks page by page and record progress, retaining only the current batch, cumulative summary, and cursor in context; do not accumulate all details. Additions or deletions across the entire canvas may invalidate traversal cursors, so query again and verify based on already processed IDs or results to avoid duplicate execution. After adding or deleting nodes or switching canvases, use `getNodeTools` to rediscover relevant functions.

## Canvas Management

| Tool | Parameters | Behavior and return value |
| --- | --- | --- |
| `addCanvas` | `{ name? }` | Creates a blank canvas and switches to it; when the name is omitted, automatically uses an unoccupied “Canvas N”. Returns an overview of the newly active canvas. |
| `switchCanvas` | `{ canvasId }` | Switches to the specified canvas after waiting for current modifications to save, returning an overview of the newly active canvas. |
| `renameCanvas` | `{ canvasId?, name }` | When the ID is omitted, renames the active canvas and updates the JSON filename. Returns an overview of the active canvas after the operation. |

After trimming leading and trailing whitespace, names must contain 1–120 characters, must not include the `.json` extension, and must be valid filenames; they cannot contain path separators, filename-invalid characters, or control characters, cannot end in a period, and cannot use system-reserved names. Same-name files are not overwritten.

Canvas IDs are associated with filenames; reread the returned ID after renaming. Renaming an inactive canvas does not switch to it. After successfully creating or switching canvases through the tools above, subsequent calls in this turn act on the newly active canvas.

## Nodes and Edges

| Tool | Parameters | Behavior and return value |
| --- | --- | --- |
| `addNode` | `{ type, position: { x, y }, label? }` | Adds a node and returns node information; query functions with `getNodeTools`. When no name is specified, uses the type's `label`. |
| `moveNodes` | `{ moves: [{ nodeId, position: { x, y } }] }` | Moves nodes in batches and returns `nodes` information. Nodes that cannot be dragged reject the operation. |
| `renameNodes` | `{ renames: [{ nodeId, label }] }` | Updates display names in batches and returns `nodes` information. Does not change node IDs. |
| `deleteNodes` | `{ nodeIds: [...] }` | Deletes nodes and their connected edges, returning `nodeIds`, `removedEdgeCount`, up to 100 `removedEdgeIds`, and `truncated`; truncation affects only the receipt. |
| `connectNodes` | `{ connections: [{ source, sourceHandle, target, targetHandle }] }` | Connects output and input ports in batches, returning `{ edges }`. When an identical connection already exists, returns the existing edge. |
| `deleteEdges` | `{ edgeIds: [...] }` | Deletes specified edges and returns `edgeIds` and associated node information in `nodes`. |
| `selectNodes` | `{ nodeIds: [...] }` | Replaces the current selection, returning `selectedCount`, up to 100 `selectedNodeIds`, and `truncated`; an empty array clears the node selection. |
| `arrangeCanvas` | `{}` | Arranges the entire current canvas: lays out top-level nodes from left to right according to actual node dimensions and edges, moves child nodes with their parent nodes, and automatically fits the viewport. Returns `arrangedCount`, up to 100 `arrangedNodeIds`, `truncated`, and `viewport`; does not modify content, edges, or selection, and does not trigger generation. |
| `fitCanvas` | `{ nodeIds?: [...] }` | Adjusts the viewport and returns `fitted`, `viewport`, `nodeCount`, and `truncated`; when `nodeIds` is provided, additionally returns up to 100 `nodeIds`; when omitted, displays all nodes. |

The `truncated` in the operation receipts above only indicates that the ID list is abbreviated; it does not mean that the operation was completed only for the previewed portion. Do not repeat operations merely to retrieve the full receipt; use read tools as needed to verify the affected scope.

### Parameter Constraints

- `position` uses canvas coordinates, not screen pixel coordinates; `x` and `y` must be finite numbers. When grid snapping is enabled, added and moved positions are rounded to the grid; use the returned `node.position` as authoritative.
- After trimming leading and trailing whitespace, node `label` must contain 1–200 characters.
- `addNode` accepts only types from the current `availableNodeTypes`; it does not accept arbitrary `data` or custom node IDs. Use registered node functions when content needs to be filled in or node parameters need to be set.
- The move, rename, delete, and connect operations above accept 1–64 items per batch, and even a single item uses an array parameter. If validation of any item fails, the entire batch is not executed; exceptions during execution do not mean that already-produced side effects are automatically rolled back, so reread before recovery.
- Tool top-level parameters use strict object validation; do not pass undeclared fields. `nodeTools.args` must also satisfy the parameter definitions of the specific node function.
- Node IDs, canvas IDs, and edge IDs are different identifiers; do not use display names in their place.

### Connection Rules

First use `getCanvasNodes({ nodeIds: [...], fields: ["ports"] })` to read ports at both ends. Each port includes `id`, `type`, and `dataType`, and may also include `label`. `source` and `target` are node IDs; `sourceHandle` and `targetHandle` are port IDs within their respective nodes.

- Connections can only go from output ports with `type: "source"` to input ports with `type: "target"`.
- Use actual port IDs; do not infer them from labels such as “image input.” Different nodes may have ports with the same name, so the owning node must also be confirmed.
- The tools follow the canvas and target node's connection validation; matching types do not guarantee that a connection can be made, as target nodes may have additional rules. When a connection is rejected, inspect the latest ports and function descriptions; do not forcibly wire connections by modifying JSON.
- When nodes or edges are prohibited from being connected, selected, moved, or deleted, comply with the returned error. To delete a node with child nodes, first delete the child nodes or include them in the same deletion batch; if content not requested by the user would be deleted, clarify the scope first and do not automatically expand the deletion operation.

## Invoking Node Functions

Use `nodeTools({ nodeId, name, args })`:

- `nodeId` and `name` must come from the same function list item; retain the complete `node:` prefix in `name`.
- Construct `args` according to the item's `parameters` JSON Schema, following required fields, enumerations, and data structures; functions with no parameters must also receive `{}`.
- Do not assume that all nodes have the same set of functions. Capabilities such as setting prompts, importing assets, and generating media must be based on what the node actually registers.
- When generation configuration needs verification or modification, if the list provides `node:getConfig`, read the current configuration and available model capabilities through it; modify options requiring changes with `node:setConfig` according to actual parameter instructions, then verify the returned result. Configuration changes do not trigger generation; continue using valid settings already confirmed by the user, and do not select a model again for ordinary editing tasks.
- Return values are determined by the node function; a function with no return value returns `null`. The 64 KiB limit of the five canvas read tools does not apply to `nodeTools` business function execution results. Successful execution does not automatically mean media generation succeeded; inspect the return content and latest node state.
- After adding a node, you may immediately query `getNodeTools` and invoke it using the returned node ID; there is no need to end the current conversation turn.

## Common Tasks

### Converting a Creative Plan into an Executable Canvas

### Creating a Canvas and Adding Nodes

Call `addCanvas({ "name": "Storyboard Draft" })`, then use `getCanvas({ "include": ["nodeTypes"] })` to query `availableNodeTypes`, and pass a type that meets the user's requirements to `addNode` as `type`. For example, the position can be `{ "x": 120, "y": 160 }`; the name is determined by user intent. Record the returned `node.id`, use `getNodeTools` to query and invoke functions to fill in node content, and finally call `fitCanvas({})`.

### Connecting Two Existing Nodes

Call `findCanvasNodes` to locate the two nodes by the name or selection state specified by the user; skip searching when IDs are known, and clarify the target first if identically named nodes cannot be distinguished. Use `getCanvasNodes` to read the output and input ports, then place the actual IDs into the `connections` array of `connectNodes`. Check both ends of the returned `edges`, then focus on the two nodes as needed.

### Finding and Reading a Specific Segment

For example, when the user specifies G51, first call `findCanvasNodes({ "query": "G51", "limit": 20 })` and confirm the target from paginated results. Replace `TARGET_ID` below with the actual returned ID:

- Verify prompts and outputs: `getCanvasNodes({ "nodeIds": ["TARGET_ID"], "fields": ["label", "data", "outputs"], "dataKeys": ["prompt", "referenceOrder"] })`. Default fields do not include `ports/data/outputs`; do not treat unrequested fields as empty values.
- Read a long prompt: `getCanvasNodes({ "nodeIds": ["TARGET_ID"], "path": ["data", "prompt"], "textLimit": 4000 })`; subsequently use the returned `nextOffset` and do not calculate it yourself based on request length.
- Query target incoming edges: `getCanvasEdges({ "nodeIds": ["TARGET_ID"], "direction": "incoming", "limit": 100 })`; query callable functions: `getNodeTools({ "nodeIds": ["TARGET_ID"], "limit": 20 })`.

### Arranging Nodes in Batches

Only when the user explicitly requests arranging the entire current canvas, call `arrangeCanvas({})` once after confirming the target; do not calculate coordinates for all nodes and move them one by one. This tool reuses the canvas's existing arrangement functionality and does not accept `nodeIds` or other local-scope parameters.

When nodes to be arranged have not been measured or cannot be moved, the tool explicitly returns an error; do not guess dimensions or bypass movement restrictions. An empty canvas normally returns empty `arrangedNodeIds`, without performing layout or viewport adjustment.

When arranging only specified shots or local nodes, read their actual positions and target scope, adjust these nodes using the `moves` array of `moveNodes`, and use `fitCanvas({ "nodeIds": [...] })` as needed to display them. When only content visibility is requested, use `fitCanvas` directly without rearranging nodes. Do not call `arrangeCanvas` for local arrangement and move the user's other nodes, and do not delete or rebuild nodes in place of moving them.

## Handling Failures

- When a node type is not enabled, a port does not exist, or a function is not registered: query the latest state using `getCanvas({ include: ["nodeTypes"] })`, `getCanvasNodes`, and `getNodeTools` respectively, then adjust the operation; do not guess replacement functions.
- When the canvas is closed, the user manually switches projects or canvases, or this turn's context becomes invalid: stop using old IDs and ask the user to resend the request in the target canvas.
- Timeout, cancellation, or save failure does not mean that an operation was rolled back. While the context remains valid, first read the latest canvas state and confirm whether nodes, edges, or canvases have already been created, then decide whether to retry to avoid duplicate creation or duplicate generation triggers.
- Tools wait for operations requiring saves to complete saving; do not directly write canvas JSON separately. Current tools do not provide general interfaces for deleting canvases, arbitrarily writing node data, or arbitrarily setting viewport parameters.