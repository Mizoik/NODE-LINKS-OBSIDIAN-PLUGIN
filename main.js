// NODE LINKS (NL)
// Plugin for making Canvas work like a node graph with user set properties and ability to visually link nodes together with properties updating

//IMPORTS
const {Plugin, PluginSettingTab, Setting, ItemView, Notice, debounce} = require('obsidian');

// MAIN DATA CONTAINERS
const PROPERTY_TEMPLATE = {
            ACTIVE: true,
            FRONTMATTER_SYNC_ENABLED: true,
            NAME: "",
            COLOUR: "#ffffff",
            FROM: [],
            TO: [],
            VISUAL:
            {
                CONTAINER_SIDE: false,
                ANCHOR_SIZE: 24,
                WIRE_OPACITY: 1.0,
                WIRE_WIDTH: 3,
                ARROW_SIZE: 12
            }
        };

// Template for per-property JavaScript frontmatter automation rules
const AUTOMATED_PROPERTY_TEMPLATE = {
            ACTIVE: true,
            NAME: "",
            EXPRESSION: ""
        };

// Global plugin defaults
const DEFAULT_SETTINGS = {
    DEBUG: false,
    // Folders excluded from automated property evaluation and global automated updates
    IGNORED_FOLDERS: [],
    VISUAL:
    {
        CANVAS_NODE_COLOUR_PROPERTY_NAME: "",
        ANCHOR_SEPARATION: { x: 1.5, y: 1 },
        CONTAINER_PADDING: "10px 10px 10px 10px",
        CONTAINER_OFFSET: 0.75,
        WIRE_STYLE: 0, // 0: STRAIGHT, 1: BEZIER, 2: SQUARE, 3: ROUNDED_SQUARE, 4: CUBIC
        // SHEMATIC_STYLE: false,
        // SCHEMATIC_GRID: false,
        // SCHEMATIC_GRID_SIZE: "16px",
        // SCHEMATIC_GRID_COLOUR: "#1c1c1c",
        // SHEMATIC_GRADIENT: false,
    },
    USER_PROPERTIES: [],
    // Ordered list of JS-automated frontmatter properties evaluated sequentially top-to-bottom
    AUTOMATED_PROPERTIES: []
};



// MAIN FUNCTION
module.exports = class NL extends Plugin
{


    // INITIALISATION
    async onload()
    {

        // RUNTIME Variables
        this.RUNTIME = 
        {
            
            // Track the currently focused view leaf across commands and hooks
            ACTIVE_VIEW: null,

            // Prevent overlapping PLUGIN_UPDATE passes while awaiting async frontmatter syncs
            PLUGIN_UPDATE_RUNNING: false,
            // AUTOMATED FRONTMATTER PROPERTIES
            AUTOMATED_PROPERTIES_GLOBAL_RUNNING: false,
            AUTOMATED_PROPERTIES_LOCAL_RUNNING: false,
            AUTOMATED_PROPERTIES_PENDING_FILES: [],
            // Tracks file paths just written by AUTOMATED_PROPERTIES_UPDATE so their own metadataCache echo does not re-trigger it
            AUTOMATED_SELF_WRITE_PATHS: new Set(),

            // FRONTMATTER SYNCS
            // GLOBAL
            FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING: false, // selectors of what kind of update plugin needs to perform.
            FRONTMATTER_LINK_SYNC_LOCAL_RUNNING: false,

            //LOCAL
            // Queue of changed .md files waiting for FRONTMATTER_LINK_SYNC_LOCAL
            LOCAL_SYNC_PENDING_FILES: [],

            LOCAL_SYNC_BUFFER: 
            {
                // Snapshot before the most recent LOCAL_SYNC_BUFFER_UPDATE call for diffing
                PREVIOUS_VIEWS: [],
                ACTIVE_VIEWS: [],
                // Tracks all currently open .md file paths so closed tabs are not mistaken for deleted properties
                OPEN_FILE_PATHS: new Set()
            }, 
            // This buffer needs to store pairs of FILENAME, FRONTMATTER PROPERTY KEY, FRONTMATTER VALUES so we can take snapshots of previous values to remove them on parents when the user removes a value from a property.

            
            STATS:
            {
                ALREADY_LINKED: [],
                NEWLY_LINKED: [],
                REMOVED_LINKS: []
                // state flags per canvas view
                // CANVAS_UPDATE_RUNNING
                // RECALCULATE_GRAPH
                // RECREATE_MASTER_LAYERSS
                // 
            },


            // CANVAS
            CANVAS_PIPELINE:
            {
                // canvas state flags
                CANVAS_UPDATE_RUNNING: false, 

                // Interactive anchor/wire hover, drag, scissors, and click-disconnect state
                ACTIVE_INTERACTION_CANVAS: null,
                DRAGGING_WIRE: false,
                DRAG_SOURCE_ANCHOR_INDEX: -1,
                DRAG_CURRENT_SCREEN: null,
                DRAG_PREVIEW_PATH: null,
                PRESSED_WIRE_INDEX: -1,
                POINTER_DOWN_SCREEN: null,
                SCISSORS: false,
                SCISSOR_START_POINT: null,
                SCISSOR_LAST_POINT: null,
                SCISSOR_CUT_WIRE_KEYS: null,
                SCISSOR_PREVIEW_LINE: null,

                PREVIOUS_VIEWS: [],
                ACTIVE_VIEWS: []
            }

        }

        // load up settings
        await this.LOAD_SETTINGS();
        this.addSettingTab(new NL_SETTINGS_TAB(this.app, this));
        

        // HOOKS AND TRIGGERS
        // Recalculate automated properties when switching away from or focusing onto a markdown view
        this.registerEvent(
            this.app.workspace.on("active-leaf-change", (LEAF) => {
                let HAS_MARKDOWN_TARGET = false;

                // Queue the previously focused markdown file (covering tab close or switch away)
                if (
                    this.RUNTIME.ACTIVE_VIEW &&
                    this.RUNTIME.ACTIVE_VIEW.file &&
                    this.RUNTIME.ACTIVE_VIEW.file.extension === "md"
                )
                {
                    this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES.push(this.RUNTIME.ACTIVE_VIEW.file);
                    HAS_MARKDOWN_TARGET = true;
                }

                // Update tracked active view reference
                if (LEAF && LEAF.view)
                {
                    this.RUNTIME.ACTIVE_VIEW = LEAF.view;
                }
                else
                {
                    this.RUNTIME.ACTIVE_VIEW = null;
                }

                // Queue the newly focused markdown file
                if (
                    this.RUNTIME.ACTIVE_VIEW &&
                    this.RUNTIME.ACTIVE_VIEW.file &&
                    this.RUNTIME.ACTIVE_VIEW.file.extension === "md"
                )
                {
                    this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES.push(this.RUNTIME.ACTIVE_VIEW.file);
                    HAS_MARKDOWN_TARGET = true;
                }

                if (HAS_MARKDOWN_TARGET)
                {
                    this.RUNTIME.AUTOMATED_PROPERTIES_LOCAL_RUNNING = true;
                    this.PLUGIN_UPDATE();
                }
            })
        );


        // Rescan open views and trigger CANVAS_UPDATE when a file is opened
        this.registerEvent(
            this.app.workspace.on("file-open", (OPENED_FILE) => {
                // "file-open"
                //     - whenever active file changes - opening file in a new tab, loading a different file in the same tab, quick switched link click file explorer or focusing another tab that holds a different file


                // Check whether a .canvas file-open is actually a new or switched canvas leaf; clicking back onto an already-active canvas from a .md node should not recalculate
                if (OPENED_FILE && OPENED_FILE.extension === "canvas")
                {
                    let HAS_NEW_OR_CHANGED_CANVAS = false;
                    const CANVAS_LEAVES = this.app.workspace.getLeavesOfType("canvas");

                    for (const CANVAS_LEAF of CANVAS_LEAVES)
                    {
                        if (CANVAS_LEAF.isDeferred || !CANVAS_LEAF.view || !CANVAS_LEAF.view.containerEl || !CANVAS_LEAF.view.containerEl.isShown())
                        {
                            continue;
                        }

                        let CURRENT_CANVAS_FILE_PATH = "";
                        if (CANVAS_LEAF.view.file && CANVAS_LEAF.view.file.path)
                        {
                            CURRENT_CANVAS_FILE_PATH = CANVAS_LEAF.view.file.path;
                        }

                        let ALREADY_ACTIVE_MATCH = false;
                        for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                        {
                            if (CANVAS_VIEW.VIEW === CANVAS_LEAF.view && CANVAS_VIEW.CANVAS_FILE_PATH === CURRENT_CANVAS_FILE_PATH)
                            {
                                ALREADY_ACTIVE_MATCH = true;
                                break;
                            }
                        }

                        if (!ALREADY_ACTIVE_MATCH)
                        {
                            HAS_NEW_OR_CHANGED_CANVAS = true;
                            break;
                        }
                    }

                    if (!HAS_NEW_OR_CHANGED_CANVAS)
                    {
                        return;
                    }

                    // Stage 0 in CANVAS_UPDATE will set RECALCULATE_GRAPH = true only for the new or switched canvas instance
                    this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                }

                // Queue newly opened markdown files for automated property evaluation
                if (OPENED_FILE && OPENED_FILE.extension === "md")
                {
                    this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES.push(OPENED_FILE);
                    this.RUNTIME.AUTOMATED_PROPERTIES_LOCAL_RUNNING = true;
                }

                // run local sync
                this.RUNTIME.FRONTMATTER_LINK_SYNC_LOCAL_RUNNING = true;

                // RUN THE UPDATE
                this.PLUGIN_UPDATE();
            })
        );


        // Rescan open views, flag layer recreation, and re-collect visible canvas views when tabs/panes move or resize
        this.registerEvent(
            this.app.workspace.on("layout-change", () => {
                
                // "layout-change"
                //     - whenever workspace changes, opening closing splitting pinning unpinning tabs, moving dragging tabs, collapsing expanding sidebars, switching a tab's mode reading live preview or when a deferred tab finishes loading.
                //     - FIRES MULTIPLE TIMES when panes load does not reliably fire when dragging a split divider just to resize panes! use resize for that

                // Check if any visible canvas leaf is currently open in the workspace
                let HAS_VISIBLE_CANVAS = false;
                const CANVAS_LEAVES = this.app.workspace.getLeavesOfType("canvas");
                for (const CANVAS_LEAF of CANVAS_LEAVES)
                {
                    if (!CANVAS_LEAF.isDeferred && CANVAS_LEAF.view && CANVAS_LEAF.view.containerEl && CANVAS_LEAF.view.containerEl.isShown())
                    {
                        HAS_VISIBLE_CANVAS = true;
                        break;
                    }
                }

                // only redraw the canvas + reapply master layer when a canvas view is open or was previously tracked for cleanup
                if (HAS_VISIBLE_CANVAS || this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS.length > 0)
                {
                    for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                    {
                        CANVAS_VIEW.RECREATE_MASTER_LAYERS = true;
                        CANVAS_VIEW.REFRESH = true;
                    }
                    this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                    this.PLUGIN_UPDATE();
                }

            })
        );

        // Recreate master layers when the application window resizes
        // Debounced so continuous window dragging does not spam layer recreation
        this.registerDomEvent(window, "resize", debounce(() => {
    
            // "resize"
            //     - triggers only when the main Electron app window itself is resized maximised/minimised misses dragging pslit pane deviders that layout change catches, fires very frequently during dragging so debounce or check
            // "rename"

            // Skip update if no canvas views are currently active
            if (this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS.length === 0)
            {
                return;
            }

            // Flag all active canvas views to recreate their master layers
            for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS) {
                CANVAS_VIEW.RECALCULATE_GRAPH = true;
                CANVAS_VIEW.RECREATE_MASTER_LAYERS = true;
                CANVAS_VIEW.REFRESH = true;
            }
            this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;

            this.PLUGIN_UPDATE();
        }, 200, true));

        // Rescan open views and rebuild canvas graphs when a file is renamed or deleted
        this.registerEvent(
            this.app.vault.on("rename", (RENAMED_FILE) => {
                // "rename"
                //     - whenever a file or a folder in the vault is renamed or moved 

                // Evaluate automated properties for the renamed markdown file, or globally if a folder was renamed
                if (RENAMED_FILE && RENAMED_FILE.extension === "md")
                {
                    this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES.push(RENAMED_FILE);
                    this.RUNTIME.AUTOMATED_PROPERTIES_LOCAL_RUNNING = true;
                }
                else
                {
                    this.RUNTIME.AUTOMATED_PROPERTIES_GLOBAL_RUNNING = true;
                }

                // Run global frontmatter sync and mark all active canvases for full graph recalculation
                this.RUNTIME.FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING = true;

                for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                {
                    CANVAS_VIEW.RECALCULATE_GRAPH = true;
                }
                this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;

                this.PLUGIN_UPDATE();
            })
        );

        this.registerEvent(
            this.app.vault.on("delete", () => {
                // "delete"
                //     - whenever a file or a folder is deleted from the vault

                // needs to be exactly the same as rename
                // Run global frontmatter sync and mark all active canvases for full graph recalculation
                this.RUNTIME.FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING = true;

                for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                {
                    CANVAS_VIEW.RECALCULATE_GRAPH = true;
                }
                this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;

                this.PLUGIN_UPDATE();
            })
        );

        // Rescan canvas views when a .canvas file is updated (e.g. .md nodes added or removed)
        this.registerEvent(
            this.app.vault.on("modify", (MODIFIED_FILE) =>
            {
                // "modify"
                //     - whenever the file is saved/written to disk by obsidian or a plugin like processFrontMatter or by an external program sync, not per key - stroke but after 2 sec after editing

                // Ignore non-canvas files here: .md edits and processFrontMatter writes are handled after cache parsing by metadataCache.on("changed")
                if (!MODIFIED_FILE || MODIFIED_FILE.extension !== "canvas")
                {
                    return;
                }

                this.RUNTIME.FRONTMATTER_LINK_SYNC_LOCAL_RUNNING = true;

                // Refresh matching active canvas view when a .canvas file is modified, and recalculate graph if nodes were added or removed
                for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                {
                    if (CANVAS_VIEW.CANVAS_FILE_PATH === MODIFIED_FILE.path)
                    {
                        let NODE_LIST_CHANGED = false;

                        if (CANVAS_VIEW.VIEW && CANVAS_VIEW.VIEW.canvas && CANVAS_VIEW.VIEW.canvas.nodes)
                        {
                            const EXISTING_NODES = new Set();
                            for (const NODE_ENTRY of CANVAS_VIEW.ALL_NODES)
                            {
                                EXISTING_NODES.add(NODE_ENTRY.NODE);
                            }

                            let LIVE_NODE_COUNT = 0;
                            for (const NODE of CANVAS_VIEW.VIEW.canvas.nodes.values())
                            {
                                // Skip group nodes to match ALL_NODES filtering in CANVAS_UPDATE
                                if
                                (
                                    (typeof NODE.getData === "function" && NODE.getData()?.type === "group")
                                    || (NODE.unknownData && NODE.unknownData.type === "group")
                                )
                                {
                                    continue;
                                }

                                LIVE_NODE_COUNT += 1;
                                if (!EXISTING_NODES.has(NODE))
                                {
                                    NODE_LIST_CHANGED = true;
                                    break;
                                }
                            }

                            if (LIVE_NODE_COUNT !== CANVAS_VIEW.ALL_NODES.length)
                            {
                                NODE_LIST_CHANGED = true;
                            }
                        }

                        if (NODE_LIST_CHANGED)
                        {
                            CANVAS_VIEW.RECALCULATE_GRAPH = true;
                        }

                        CANVAS_VIEW.REFRESH = true;
                        this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                    }
                }

                this.PLUGIN_UPDATE();

            })
        );

        // Trigger local frontmatter sync when an open .md file's parsed frontmatter changes
        this.registerEvent(
            this.app.metadataCache.on("changed", async (CHANGED_FILE) =>
            {
               // "changed"
               //     - right after metadataCache finishes parsing .md file's updated contnent - frontmater links tags headings file's modification or creation only for .md files. 

               // Ignore non-markdown files
               if (!CHANGED_FILE || CHANGED_FILE.extension !== "md")
               {
                   return;
               }

               // Skip re-queueing automated properties for the echo event caused by our own automated write
               if (this.RUNTIME.AUTOMATED_SELF_WRITE_PATHS.has(CHANGED_FILE.path))
               {
                   this.RUNTIME.AUTOMATED_SELF_WRITE_PATHS.delete(CHANGED_FILE.path);
               }
               else
               {
                   this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES.push(CHANGED_FILE);
                   this.RUNTIME.AUTOMATED_PROPERTIES_LOCAL_RUNNING = true;
               }
               
               this.RUNTIME.FRONTMATTER_LINK_SYNC_LOCAL_RUNNING = true;

               // Flag every visible active canvas view for graph recalculation and redraw refresh when markdown metadata changes
               if (this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS.length > 0)
               {
                   for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                   {
                       CANVAS_VIEW.RECALCULATE_GRAPH = true;
                       CANVAS_VIEW.REFRESH = true;
                   }
                   this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
               }

               await this.PLUGIN_UPDATE();


            })
        );

        // GLOBAL RESYNC

        // HOTKEYS | SHORTCUTS
        // Manual command to run safe global add-only frontmatter sync
        this.addCommand({
            id: "NODE_LINKS_FRONTMATTER_LINK_SYNC_GLOBAL",
            name: "NODE LINKS - GLOBAL FRONTMATTER SYNC",
            callback: async () =>
            {
                // Run global automated properties alongside global link sync through PLUGIN_UPDATE
                this.RUNTIME.AUTOMATED_PROPERTIES_GLOBAL_RUNNING = true;
                // Route global sync through RUNTIME flag and PLUGIN_UPDATE
                this.RUNTIME.FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING = true;
                await this.PLUGIN_UPDATE();

                // Redraw open markdown views after global sync so Reading Mode and Properties UI reflect changes immediately
                const MARKDOWN_LEAVES = this.app.workspace.getLeavesOfType("markdown");
                for (const MARKDOWN_LEAF of MARKDOWN_LEAVES)
                {
                    if (typeof MARKDOWN_LEAF.rebuildView === "function")
                    {
                        await MARKDOWN_LEAF.rebuildView();
                    }
                    else if (MARKDOWN_LEAF.view && typeof MARKDOWN_LEAF.view.getMode === "function" && MARKDOWN_LEAF.view.getMode() === "preview" && MARKDOWN_LEAF.view.previewMode)
                    {
                        MARKDOWN_LEAF.view.previewMode.rerender(true);
                    }
                }
            }
        });

        // SCISSORS TOOL

        // Command to toggle scissor wire-cutting mode on an active canvas view
        this.addCommand({
            id: "NODE_LINKS_WIRE_SCISSORS_TOGGLE",
            name: "NODE LINKS - WIRE SCISSORS TOGGLE",
            checkCallback: (CHECKING) =>
            {
                const ACTIVE_LEAF = this.app.workspace.getMostRecentLeaf();
                if (
                    ACTIVE_LEAF &&
                    ACTIVE_LEAF.view &&
                    typeof ACTIVE_LEAF.view.getViewType === "function" &&
                    ACTIVE_LEAF.view.getViewType() === "canvas" &&
                    ACTIVE_LEAF.view.canvas
                )
                {
                    if (!CHECKING)
                    {
                        this.RUNTIME.CANVAS_PIPELINE.SCISSORS = !this.RUNTIME.CANVAS_PIPELINE.SCISSORS;

                        if (!this.RUNTIME.CANVAS_PIPELINE.SCISSORS)
                        {
                            this.RUNTIME.CANVAS_PIPELINE.SCISSOR_START_POINT = null;
                            this.RUNTIME.CANVAS_PIPELINE.SCISSOR_LAST_POINT = null;
                            this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS = null;
                            this.RUNTIME.CANVAS_PIPELINE.SCISSOR_PREVIEW_LINE = null;
                            this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = null;
                        }

                        for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                        {
                            if (CANVAS_INSTANCE.MASTER_LAYERS && CANVAS_INSTANCE.MASTER_LAYERS.SCISSORS_PATH_LAYER)
                            {
                                CANVAS_INSTANCE.MASTER_LAYERS.SCISSORS_PATH_LAYER.replaceChildren();
                            }
                            if (CANVAS_INSTANCE.VIEW && CANVAS_INSTANCE.VIEW.canvas && CANVAS_INSTANCE.VIEW.canvas.wrapperEl)
                            {
                                if (this.RUNTIME.CANVAS_PIPELINE.SCISSORS)
                                {
                                    CANVAS_INSTANCE.VIEW.canvas.wrapperEl.style.cursor = "crosshair";
                                }
                                else
                                {
                                    CANVAS_INSTANCE.VIEW.canvas.wrapperEl.style.cursor = "";
                                }
                            }
                        }

                        if (this.RUNTIME.CANVAS_PIPELINE.SCISSORS)
                        {
                            new Notice("NODE LINKS: Scissor tool active — drag across wires to cut");
                        }
                        else
                        {
                            new Notice("NODE LINKS: Scissor tool deactivated");
                        }
                    }
                    return true;
                }
                return false;
            }
        });

        // Anchor/wire hover, wire drag-to-connect, scissor sweep, and click-to-disconnect interaction hooks
        this.registerDomEvent(window, "pointerdown", (POINTER_EVENT) =>
        {
            if (POINTER_EVENT.button !== 0)
            {
                return;
            }

            let TARGET_CANVAS_INSTANCE = null;
            for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
            {
                if (
                    CANVAS_INSTANCE.VIEW &&
                    CANVAS_INSTANCE.VIEW.canvas &&
                    CANVAS_INSTANCE.VIEW.canvas.wrapperEl &&
                    CANVAS_INSTANCE.VIEW.canvas.wrapperEl.contains(POINTER_EVENT.target)
                )
                {
                    TARGET_CANVAS_INSTANCE = CANVAS_INSTANCE;
                    break;
                }
            }

            if (!TARGET_CANVAS_INSTANCE)
            {
                return;
            }

            // Start scissor cut sweep anywhere on the active canvas when scissor mode is enabled
            if (this.RUNTIME.CANVAS_PIPELINE.SCISSORS)
            {
                POINTER_EVENT.preventDefault();
                POINTER_EVENT.stopPropagation();

                const WRAPPER_BOUNDING_BOX = TARGET_CANVAS_INSTANCE.VIEW.canvas.wrapperEl.getBoundingClientRect();
                const POINTER_SCREEN_X = POINTER_EVENT.clientX - WRAPPER_BOUNDING_BOX.left;
                const POINTER_SCREEN_Y = POINTER_EVENT.clientY - WRAPPER_BOUNDING_BOX.top;

                this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = TARGET_CANVAS_INSTANCE;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_START_POINT = {
                    X: POINTER_SCREEN_X,
                    Y: POINTER_SCREEN_Y
                };
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_LAST_POINT = {
                    X: POINTER_SCREEN_X,
                    Y: POINTER_SCREEN_Y
                };
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS = new Set();

                const SCISSORS_PATH_LAYER = TARGET_CANVAS_INSTANCE.MASTER_LAYERS.SCISSORS_PATH_LAYER;
                if (SCISSORS_PATH_LAYER)
                {
                    SCISSORS_PATH_LAYER.replaceChildren();
                    const SCISSOR_LINE = document.createElementNS("http://www.w3.org/2000/svg", "line");
                    SCISSOR_LINE.setAttribute("x1", String(POINTER_SCREEN_X));
                    SCISSOR_LINE.setAttribute("y1", String(POINTER_SCREEN_Y));
                    SCISSOR_LINE.setAttribute("x2", String(POINTER_SCREEN_X));
                    SCISSOR_LINE.setAttribute("y2", String(POINTER_SCREEN_Y));
                    SCISSOR_LINE.setAttribute("stroke", "#ff2222");
                    SCISSOR_LINE.setAttribute("stroke-width", "2");
                    SCISSOR_LINE.setAttribute("stroke-dasharray", "4 4");
                    SCISSOR_LINE.style.pointerEvents = "none";
                    SCISSORS_PATH_LAYER.appendChild(SCISSOR_LINE);
                    this.RUNTIME.CANVAS_PIPELINE.SCISSOR_PREVIEW_LINE = SCISSOR_LINE;
                }
                return;
            }

            // Clicking inside a node cancels any active wire drag and skips anchor/wire hit-testing
            if (POINTER_EVENT.target && POINTER_EVENT.target.closest && POINTER_EVENT.target.closest(".canvas-node"))
            {
                this.RUNTIME.CANVAS_PIPELINE.PRESSED_WIRE_INDEX = -1;
                this.RUNTIME.CANVAS_PIPELINE.POINTER_DOWN_SCREEN = null;

                if (this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE)
                {
                    const INTERACTION_CANVAS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS;
                    this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE = false;
                    this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX = -1;
                    this.RUNTIME.CANVAS_PIPELINE.DRAG_CURRENT_SCREEN = null;
                    this.RUNTIME.CANVAS_PIPELINE.DRAG_PREVIEW_PATH = null;
                    this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = null;

                    if (INTERACTION_CANVAS)
                    {
                        if (INTERACTION_CANVAS.MASTER_LAYERS && INTERACTION_CANVAS.MASTER_LAYERS.WIRE_DRAG_LAYER)
                        {
                            INTERACTION_CANVAS.MASTER_LAYERS.WIRE_DRAG_LAYER.replaceChildren();
                        }
                        INTERACTION_CANVAS.HOVERED_ANCHOR_INDEX = -1;
                        INTERACTION_CANVAS.REDRAW = true;
                        this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                        this.PLUGIN_UPDATE();
                    }
                }
                return;
            }

            const WRAPPER_ELEMENT = TARGET_CANVAS_INSTANCE.VIEW.canvas.wrapperEl;
            const WRAPPER_BOUNDING_BOX = WRAPPER_ELEMENT.getBoundingClientRect();
            const POINTER_SCREEN_X = Math.floor(POINTER_EVENT.clientX - WRAPPER_BOUNDING_BOX.left);
            const POINTER_SCREEN_Y = Math.floor(POINTER_EVENT.clientY - WRAPPER_BOUNDING_BOX.top);

            if (
                POINTER_SCREEN_X < 0 ||
                POINTER_SCREEN_Y < 0 ||
                POINTER_SCREEN_X >= WRAPPER_BOUNDING_BOX.width ||
                POINTER_SCREEN_Y >= WRAPPER_BOUNDING_BOX.height
            )
            {
                return;
            }

            // Check anchor index layer first so anchors take priority over attached wires
            const OUTPUT_ANCHOR_INDEX_LAYER = TARGET_CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER;
            if (
                OUTPUT_ANCHOR_INDEX_LAYER &&
                POINTER_SCREEN_X < OUTPUT_ANCHOR_INDEX_LAYER.width &&
                POINTER_SCREEN_Y < OUTPUT_ANCHOR_INDEX_LAYER.height
            )
            {
                const ANCHOR_PIXEL_DATA = OUTPUT_ANCHOR_INDEX_LAYER
                    .getContext("2d", { willReadFrequently: true })
                    .getImageData(POINTER_SCREEN_X, POINTER_SCREEN_Y, 1, 1)
                    .data;

                if (ANCHOR_PIXEL_DATA[3] > 0)
                {
                    const ANCHOR_COLOUR_INTEGER = (ANCHOR_PIXEL_DATA[0] << 16) | (ANCHOR_PIXEL_DATA[1] << 8) | ANCHOR_PIXEL_DATA[2];
                    if (ANCHOR_COLOUR_INTEGER !== 0)
                    {
                        const ANCHOR_INDEX = (Math.imul(ANCHOR_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
                        if (ANCHOR_INDEX >= 0 && ANCHOR_INDEX < TARGET_CANVAS_INSTANCE.ANCHORS.length)
                        {
                            const SOURCE_ANCHOR_METADATA = TARGET_CANVAS_INSTANCE.ANCHORS[ANCHOR_INDEX];
                            const SOURCE_ANCHOR = TARGET_CANVAS_INSTANCE.ACTIVE_NODES[SOURCE_ANCHOR_METADATA.NODE_ID]
                                ?.PROPERTIES[SOURCE_ANCHOR_METADATA.NODE_PROPERTIES_ID]
                                ?.ANCHORS[SOURCE_ANCHOR_METADATA.ANCHOR_ID];

                            if (SOURCE_ANCHOR && SOURCE_ANCHOR.POSITION)
                            {
                                POINTER_EVENT.preventDefault();
                                POINTER_EVENT.stopPropagation();

                                this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = TARGET_CANVAS_INSTANCE;
                                this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE = true;
                                this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX = ANCHOR_INDEX;
                                this.RUNTIME.CANVAS_PIPELINE.DRAG_CURRENT_SCREEN = {
                                    X: POINTER_SCREEN_X,
                                    Y: POINTER_SCREEN_Y
                                };
                                this.RUNTIME.CANVAS_PIPELINE.PRESSED_WIRE_INDEX = -1;
                                this.RUNTIME.CANVAS_PIPELINE.POINTER_DOWN_SCREEN = null;

                                const SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[SOURCE_ANCHOR_METADATA.PROPERTY_ID];
                                let PREVIEW_COLOUR = "#ffffff";
                                if (SOURCE_USER_PROPERTY && SOURCE_USER_PROPERTY.COLOUR)
                                {
                                    PREVIEW_COLOUR = SOURCE_USER_PROPERTY.COLOUR;
                                }
                                let PREVIEW_WIRE_WIDTH = 3;
                                if (SOURCE_USER_PROPERTY && SOURCE_USER_PROPERTY.VISUAL && SOURCE_USER_PROPERTY.VISUAL.WIRE_WIDTH !== undefined)
                                {
                                    PREVIEW_WIRE_WIDTH = SOURCE_USER_PROPERTY.VISUAL.WIRE_WIDTH;
                                }

                                let CANVAS_SCALE = Math.pow(2, TARGET_CANVAS_INSTANCE.VIEW.canvas.zoom || 0);
                                if (TARGET_CANVAS_INSTANCE.VIEW.canvas.scale !== undefined && TARGET_CANVAS_INSTANCE.VIEW.canvas.scale !== null)
                                {
                                    CANVAS_SCALE = TARGET_CANVAS_INSTANCE.VIEW.canvas.scale;
                                }

                                const OFFSET_X = (WRAPPER_BOUNDING_BOX.width / 2) - (TARGET_CANVAS_INSTANCE.VIEW.canvas.x * CANVAS_SCALE);
                                const OFFSET_Y = (WRAPPER_BOUNDING_BOX.height / 2) - (TARGET_CANVAS_INSTANCE.VIEW.canvas.y * CANVAS_SCALE);
                                const START_SCREEN_X = (SOURCE_ANCHOR.POSITION.x * CANVAS_SCALE) + OFFSET_X;
                                const START_SCREEN_Y = (SOURCE_ANCHOR.POSITION.y * CANVAS_SCALE) + OFFSET_Y;

                                const WIRE_DRAG_LAYER = TARGET_CANVAS_INSTANCE.MASTER_LAYERS.WIRE_DRAG_LAYER;
                                if (WIRE_DRAG_LAYER)
                                {
                                    WIRE_DRAG_LAYER.replaceChildren();
                                    const PREVIEW_PATH = document.createElementNS("http://www.w3.org/2000/svg", "path");
                                    PREVIEW_PATH.setAttribute("stroke", PREVIEW_COLOUR);
                                    PREVIEW_PATH.setAttribute("stroke-width", String(PREVIEW_WIRE_WIDTH * CANVAS_SCALE));
                                    PREVIEW_PATH.setAttribute("stroke-dasharray", "6 4");
                                    PREVIEW_PATH.setAttribute("fill", "none");
                                    PREVIEW_PATH.setAttribute(
                                        "d",
                                        `M ${START_SCREEN_X.toFixed(1)} ${START_SCREEN_Y.toFixed(1)} L ${POINTER_SCREEN_X.toFixed(1)} ${POINTER_SCREEN_Y.toFixed(1)}`
                                    );
                                    WIRE_DRAG_LAYER.appendChild(PREVIEW_PATH);
                                    this.RUNTIME.CANVAS_PIPELINE.DRAG_PREVIEW_PATH = PREVIEW_PATH;
                                }

                                TARGET_CANVAS_INSTANCE.HOVERED_ANCHOR_INDEX = ANCHOR_INDEX;
                                TARGET_CANVAS_INSTANCE.HOVERED_WIRE_INDEX = -1;
                                TARGET_CANVAS_INSTANCE.REDRAW = true;
                                this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                                this.PLUGIN_UPDATE();
                                return;
                            }
                        }
                    }
                }
            }

            // Check wire index layer when pointer is not on an anchor so clicks can disconnect wires
            const OUTPUT_WIRE_INDEX_LAYER = TARGET_CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER;
            if (
                OUTPUT_WIRE_INDEX_LAYER &&
                POINTER_SCREEN_X < OUTPUT_WIRE_INDEX_LAYER.width &&
                POINTER_SCREEN_Y < OUTPUT_WIRE_INDEX_LAYER.height
            )
            {
                const WIRE_PIXEL_DATA = OUTPUT_WIRE_INDEX_LAYER
                    .getContext("2d", { willReadFrequently: true })
                    .getImageData(POINTER_SCREEN_X, POINTER_SCREEN_Y, 1, 1)
                    .data;

                if (WIRE_PIXEL_DATA[3] > 0)
                {
                    const WIRE_COLOUR_INTEGER = (WIRE_PIXEL_DATA[0] << 16) | (WIRE_PIXEL_DATA[1] << 8) | WIRE_PIXEL_DATA[2];
                    if (WIRE_COLOUR_INTEGER !== 0)
                    {
                        const WIRE_INDEX = (Math.imul(WIRE_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
                        if (WIRE_INDEX >= 0 && WIRE_INDEX < TARGET_CANVAS_INSTANCE.WIRES.length)
                        {
                            POINTER_EVENT.stopPropagation();
                            this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = TARGET_CANVAS_INSTANCE;
                            this.RUNTIME.CANVAS_PIPELINE.PRESSED_WIRE_INDEX = WIRE_INDEX;
                            this.RUNTIME.CANVAS_PIPELINE.POINTER_DOWN_SCREEN = {
                                X: POINTER_EVENT.clientX,
                                Y: POINTER_EVENT.clientY
                            };
                            return;
                        }
                    }
                }
            }

            this.RUNTIME.CANVAS_PIPELINE.PRESSED_WIRE_INDEX = -1;
            this.RUNTIME.CANVAS_PIPELINE.POINTER_DOWN_SCREEN = null;
        }, { capture: true });

        // Track scissor sweep, wire drag preview, and anchor/wire hover states
        this.registerDomEvent(window, "pointermove", async (POINTER_EVENT) =>
        {
            // Sweep scissor line and cut any crossed wires using OUTPUT_WIRE_INDEX_LAYER
            if (this.RUNTIME.CANVAS_PIPELINE.SCISSORS && this.RUNTIME.CANVAS_PIPELINE.SCISSOR_START_POINT)
            {
                const INTERACTION_CANVAS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS;
                if (
                    !INTERACTION_CANVAS ||
                    !INTERACTION_CANVAS.VIEW ||
                    !INTERACTION_CANVAS.VIEW.canvas ||
                    !INTERACTION_CANVAS.VIEW.canvas.wrapperEl
                )
                {
                    return;
                }

                const WRAPPER_BOUNDING_BOX = INTERACTION_CANVAS.VIEW.canvas.wrapperEl.getBoundingClientRect();
                const POINTER_SCREEN_X = POINTER_EVENT.clientX - WRAPPER_BOUNDING_BOX.left;
                const POINTER_SCREEN_Y = POINTER_EVENT.clientY - WRAPPER_BOUNDING_BOX.top;

                if (this.RUNTIME.CANVAS_PIPELINE.SCISSOR_PREVIEW_LINE)
                {
                    this.RUNTIME.CANVAS_PIPELINE.SCISSOR_PREVIEW_LINE.setAttribute("x2", String(POINTER_SCREEN_X));
                    this.RUNTIME.CANVAS_PIPELINE.SCISSOR_PREVIEW_LINE.setAttribute("y2", String(POINTER_SCREEN_Y));
                }

                // Update SCISSOR_LAST_POINT synchronously before any async writes so rapid pointermove events do not re-scan the same segment
                const PREVIOUS_SCISSOR_POINT = this.RUNTIME.CANVAS_PIPELINE.SCISSOR_LAST_POINT;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_LAST_POINT = {
                    X: POINTER_SCREEN_X,
                    Y: POINTER_SCREEN_Y
                };

                const OUTPUT_WIRE_INDEX_LAYER = INTERACTION_CANVAS.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER;
                if (OUTPUT_WIRE_INDEX_LAYER && PREVIOUS_SCISSOR_POINT)
                {
                    const LAST_INTEGER_X = Math.floor(PREVIOUS_SCISSOR_POINT.X);
                    const LAST_INTEGER_Y = Math.floor(PREVIOUS_SCISSOR_POINT.Y);
                    const CURRENT_INTEGER_X = Math.floor(POINTER_SCREEN_X);
                    const CURRENT_INTEGER_Y = Math.floor(POINTER_SCREEN_Y);

                    const MINIMUM_SAMPLE_X = Math.max(0, Math.min(LAST_INTEGER_X, CURRENT_INTEGER_X));
                    const MAXIMUM_SAMPLE_X = Math.min(OUTPUT_WIRE_INDEX_LAYER.width - 1, Math.max(LAST_INTEGER_X, CURRENT_INTEGER_X));
                    const MINIMUM_SAMPLE_Y = Math.max(0, Math.min(LAST_INTEGER_Y, CURRENT_INTEGER_Y));
                    const MAXIMUM_SAMPLE_Y = Math.min(OUTPUT_WIRE_INDEX_LAYER.height - 1, Math.max(LAST_INTEGER_Y, CURRENT_INTEGER_Y));

                    if (MAXIMUM_SAMPLE_X >= MINIMUM_SAMPLE_X && MAXIMUM_SAMPLE_Y >= MINIMUM_SAMPLE_Y)
                    {
                        const SAMPLE_WIDTH = (MAXIMUM_SAMPLE_X - MINIMUM_SAMPLE_X) + 1;
                        const SAMPLE_HEIGHT = (MAXIMUM_SAMPLE_Y - MINIMUM_SAMPLE_Y) + 1;
                        const WIRE_BOX_IMAGE_DATA = OUTPUT_WIRE_INDEX_LAYER
                            .getContext("2d", { willReadFrequently: true })
                            .getImageData(MINIMUM_SAMPLE_X, MINIMUM_SAMPLE_Y, SAMPLE_WIDTH, SAMPLE_HEIGHT)
                            .data;

                        const STEP_COUNT = Math.max(
                            1,
                            Math.ceil(Math.hypot(CURRENT_INTEGER_X - LAST_INTEGER_X, CURRENT_INTEGER_Y - LAST_INTEGER_Y))
                        );

                        const WRITE_TASKS = [];
                        for (let STEP_INDEX = 0; STEP_INDEX <= STEP_COUNT; STEP_INDEX++)
                        {
                            const RATIO = STEP_INDEX / STEP_COUNT;
                            const SAMPLE_X = Math.round(LAST_INTEGER_X + ((CURRENT_INTEGER_X - LAST_INTEGER_X) * RATIO));
                            const SAMPLE_Y = Math.round(LAST_INTEGER_Y + ((CURRENT_INTEGER_Y - LAST_INTEGER_Y) * RATIO));

                            if (
                                SAMPLE_X < MINIMUM_SAMPLE_X ||
                                SAMPLE_X > MAXIMUM_SAMPLE_X ||
                                SAMPLE_Y < MINIMUM_SAMPLE_Y ||
                                SAMPLE_Y > MAXIMUM_SAMPLE_Y
                            )
                            {
                                continue;
                            }

                            const PIXEL_OFFSET = (((SAMPLE_Y - MINIMUM_SAMPLE_Y) * SAMPLE_WIDTH) + (SAMPLE_X - MINIMUM_SAMPLE_X)) * 4;
                            if (WIRE_BOX_IMAGE_DATA[PIXEL_OFFSET + 3] === 0)
                            {
                                continue;
                            }

                            const WIRE_COLOUR_INTEGER = (WIRE_BOX_IMAGE_DATA[PIXEL_OFFSET] << 16) |
                                (WIRE_BOX_IMAGE_DATA[PIXEL_OFFSET + 1] << 8) |
                                WIRE_BOX_IMAGE_DATA[PIXEL_OFFSET + 2];
                            if (WIRE_COLOUR_INTEGER === 0)
                            {
                                continue;
                            }

                            const WIRE_INDEX = (Math.imul(WIRE_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
                            if (WIRE_INDEX < 0 || WIRE_INDEX >= INTERACTION_CANVAS.WIRES.length)
                            {
                                continue;
                            }

                            const WIRE = INTERACTION_CANVAS.WIRES[WIRE_INDEX];
                            const SOURCE_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[WIRE.SOURCE_ANCHOR_ID];
                            const PARTNER_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[WIRE.PARTNER_ANCHOR_ID];
                            if (!SOURCE_ANCHOR_METADATA || !PARTNER_ANCHOR_METADATA)
                            {
                                continue;
                            }

                            const SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[SOURCE_ANCHOR_METADATA.PROPERTY_ID];
                            const PARTNER_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[PARTNER_ANCHOR_METADATA.PROPERTY_ID];
                            const SOURCE_ACTIVE_NODE = INTERACTION_CANVAS.ACTIVE_NODES[SOURCE_ANCHOR_METADATA.NODE_ID];
                            const PARTNER_ACTIVE_NODE = INTERACTION_CANVAS.ACTIVE_NODES[PARTNER_ANCHOR_METADATA.NODE_ID];
                            const SOURCE_FILE = INTERACTION_CANVAS.ALL_NODES[SOURCE_ACTIVE_NODE?.NODE_ID]?.NODE?.file;
                            const PARTNER_FILE = INTERACTION_CANVAS.ALL_NODES[PARTNER_ACTIVE_NODE?.NODE_ID]?.NODE?.file;
                            if (!SOURCE_FILE || !PARTNER_FILE || !SOURCE_USER_PROPERTY || !PARTNER_USER_PROPERTY)
                            {
                                continue;
                            }

                            const ENDPOINT_A = `${SOURCE_FILE.path}|${SOURCE_USER_PROPERTY.NAME}`;
                            const ENDPOINT_B = `${PARTNER_FILE.path}|${PARTNER_USER_PROPERTY.NAME}`;
                            let WIRE_KEY = `${ENDPOINT_B}::${ENDPOINT_A}`;
                            if (ENDPOINT_A < ENDPOINT_B)
                            {
                                WIRE_KEY = `${ENDPOINT_A}::${ENDPOINT_B}`;
                            }

                            if (this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS && this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS.has(WIRE_KEY))
                            {
                                continue;
                            }
                            if (this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS)
                            {
                                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS.add(WIRE_KEY);
                            }

                            if (SOURCE_USER_PROPERTY.FRONTMATTER_SYNC_ENABLED !== false)
                            {
                                const SOURCE_FRONTMATTER = this.app.metadataCache.getFileCache(SOURCE_FILE)?.frontmatter;
                                if (SOURCE_FRONTMATTER && Array.isArray(SOURCE_FRONTMATTER[SOURCE_USER_PROPERTY.NAME]))
                                {
                                    WRITE_TASKS.push(
                                        this.app.fileManager.processFrontMatter(SOURCE_FILE, (FRONTMATTER) =>
                                        {
                                            const CURRENT_VALUE = FRONTMATTER[SOURCE_USER_PROPERTY.NAME];
                                            if (!Array.isArray(CURRENT_VALUE))
                                            {
                                                return;
                                            }
                                            const FILTERED_LIST = [];
                                            for (const RAW_VALUE of CURRENT_VALUE)
                                            {
                                                let SHOULD_REMOVE = false;
                                                if (typeof RAW_VALUE === "string")
                                                {
                                                    const WIKI_LINK = RAW_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                                    if (WIKI_LINK)
                                                    {
                                                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), SOURCE_FILE.path);
                                                        if (RESOLVED_FILE && RESOLVED_FILE.path === PARTNER_FILE.path)
                                                        {
                                                            SHOULD_REMOVE = true;
                                                        }
                                                    }
                                                }
                                                if (!SHOULD_REMOVE)
                                                {
                                                    FILTERED_LIST.push(RAW_VALUE);
                                                }
                                            }
                                            FRONTMATTER[SOURCE_USER_PROPERTY.NAME] = FILTERED_LIST;
                                        })
                                    );
                                }
                            }

                            if (PARTNER_USER_PROPERTY.FRONTMATTER_SYNC_ENABLED !== false)
                            {
                                const PARTNER_FRONTMATTER = this.app.metadataCache.getFileCache(PARTNER_FILE)?.frontmatter;
                                if (PARTNER_FRONTMATTER && Array.isArray(PARTNER_FRONTMATTER[PARTNER_USER_PROPERTY.NAME]))
                                {
                                    WRITE_TASKS.push(
                                        this.app.fileManager.processFrontMatter(PARTNER_FILE, (FRONTMATTER) =>
                                        {
                                            const CURRENT_VALUE = FRONTMATTER[PARTNER_USER_PROPERTY.NAME];
                                            if (!Array.isArray(CURRENT_VALUE))
                                            {
                                                return;
                                            }
                                            const FILTERED_LIST = [];
                                            for (const RAW_VALUE of CURRENT_VALUE)
                                            {
                                                let SHOULD_REMOVE = false;
                                                if (typeof RAW_VALUE === "string")
                                                {
                                                    const WIKI_LINK = RAW_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                                    if (WIKI_LINK)
                                                    {
                                                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), PARTNER_FILE.path);
                                                        if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                                                        {
                                                            SHOULD_REMOVE = true;
                                                        }
                                                    }
                                                }
                                                if (!SHOULD_REMOVE)
                                                {
                                                    FILTERED_LIST.push(RAW_VALUE);
                                                }
                                            }
                                            FRONTMATTER[PARTNER_USER_PROPERTY.NAME] = FILTERED_LIST;
                                        })
                                    );
                                }
                            }
                        }

                        if (WRITE_TASKS.length > 0)
                        {
                            await Promise.all(WRITE_TASKS);
                            INTERACTION_CANVAS.REFRESH = true;
                            this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                            await this.PLUGIN_UPDATE();
                        }
                    }
                }
                return;
            }

            if (this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE)
            {
                const INTERACTION_CANVAS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS;
                if (
                    !INTERACTION_CANVAS ||
                    !INTERACTION_CANVAS.VIEW ||
                    !INTERACTION_CANVAS.VIEW.canvas ||
                    !INTERACTION_CANVAS.VIEW.canvas.wrapperEl
                )
                {
                    return;
                }

                const WRAPPER_ELEMENT = INTERACTION_CANVAS.VIEW.canvas.wrapperEl;
                const WRAPPER_BOUNDING_BOX = WRAPPER_ELEMENT.getBoundingClientRect();
                const POINTER_SCREEN_X = POINTER_EVENT.clientX - WRAPPER_BOUNDING_BOX.left;
                const POINTER_SCREEN_Y = POINTER_EVENT.clientY - WRAPPER_BOUNDING_BOX.top;

                this.RUNTIME.CANVAS_PIPELINE.DRAG_CURRENT_SCREEN = {
                    X: POINTER_SCREEN_X,
                    Y: POINTER_SCREEN_Y
                };

                const SOURCE_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX];
                const SOURCE_ANCHOR = INTERACTION_CANVAS.ACTIVE_NODES[SOURCE_ANCHOR_METADATA?.NODE_ID]
                    ?.PROPERTIES[SOURCE_ANCHOR_METADATA?.NODE_PROPERTIES_ID]
                    ?.ANCHORS[SOURCE_ANCHOR_METADATA?.ANCHOR_ID];

                if (SOURCE_ANCHOR && SOURCE_ANCHOR.POSITION && this.RUNTIME.CANVAS_PIPELINE.DRAG_PREVIEW_PATH)
                {
                    let CANVAS_SCALE = Math.pow(2, INTERACTION_CANVAS.VIEW.canvas.zoom || 0);
                    if (INTERACTION_CANVAS.VIEW.canvas.scale !== undefined && INTERACTION_CANVAS.VIEW.canvas.scale !== null)
                    {
                        CANVAS_SCALE = INTERACTION_CANVAS.VIEW.canvas.scale;
                    }

                    const OFFSET_X = (WRAPPER_BOUNDING_BOX.width / 2) - (INTERACTION_CANVAS.VIEW.canvas.x * CANVAS_SCALE);
                    const OFFSET_Y = (WRAPPER_BOUNDING_BOX.height / 2) - (INTERACTION_CANVAS.VIEW.canvas.y * CANVAS_SCALE);
                    const START_SCREEN_X = (SOURCE_ANCHOR.POSITION.x * CANVAS_SCALE) + OFFSET_X;
                    const START_SCREEN_Y = (SOURCE_ANCHOR.POSITION.y * CANVAS_SCALE) + OFFSET_Y;

                    this.RUNTIME.CANVAS_PIPELINE.DRAG_PREVIEW_PATH.setAttribute(
                        "d",
                        `M ${START_SCREEN_X.toFixed(1)} ${START_SCREEN_Y.toFixed(1)} L ${POINTER_SCREEN_X.toFixed(1)} ${POINTER_SCREEN_Y.toFixed(1)}`
                    );
                }

                // Highlight compatible target anchor if hovered during drag
                let NEXT_HOVERED_ANCHOR_INDEX = -1;
                const INTEGER_SCREEN_X = Math.floor(POINTER_SCREEN_X);
                const INTEGER_SCREEN_Y = Math.floor(POINTER_SCREEN_Y);
                const OUTPUT_ANCHOR_INDEX_LAYER = INTERACTION_CANVAS.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER;

                if (
                    !(POINTER_EVENT.target && POINTER_EVENT.target.closest && POINTER_EVENT.target.closest(".canvas-node")) &&
                    OUTPUT_ANCHOR_INDEX_LAYER &&
                    INTEGER_SCREEN_X >= 0 &&
                    INTEGER_SCREEN_Y >= 0 &&
                    INTEGER_SCREEN_X < OUTPUT_ANCHOR_INDEX_LAYER.width &&
                    INTEGER_SCREEN_Y < OUTPUT_ANCHOR_INDEX_LAYER.height
                )
                {
                    const ANCHOR_PIXEL_DATA = OUTPUT_ANCHOR_INDEX_LAYER
                        .getContext("2d", { willReadFrequently: true })
                        .getImageData(INTEGER_SCREEN_X, INTEGER_SCREEN_Y, 1, 1)
                        .data;

                    if (ANCHOR_PIXEL_DATA[3] > 0)
                    {
                        const ANCHOR_COLOUR_INTEGER = (ANCHOR_PIXEL_DATA[0] << 16) | (ANCHOR_PIXEL_DATA[1] << 8) | ANCHOR_PIXEL_DATA[2];
                        if (ANCHOR_COLOUR_INTEGER !== 0)
                        {
                            const TARGET_ANCHOR_INDEX = (Math.imul(ANCHOR_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
                            if (TARGET_ANCHOR_INDEX >= 0 && TARGET_ANCHOR_INDEX < INTERACTION_CANVAS.ANCHORS.length)
                            {
                                // Only highlight compatible target anchors (or the source anchor) while dragging
                                const TARGET_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[TARGET_ANCHOR_INDEX];
                                if (TARGET_ANCHOR_INDEX === this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX)
                                {
                                    NEXT_HOVERED_ANCHOR_INDEX = TARGET_ANCHOR_INDEX;
                                }
                                else if (SOURCE_ANCHOR_METADATA && TARGET_ANCHOR_METADATA.NODE_ID !== SOURCE_ANCHOR_METADATA.NODE_ID)
                                {
                                    const SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[SOURCE_ANCHOR_METADATA.PROPERTY_ID];
                                    const TARGET_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[TARGET_ANCHOR_METADATA.PROPERTY_ID];
                                    if (SOURCE_USER_PROPERTY && TARGET_USER_PROPERTY)
                                    {
                                        const BOTH_NAME_MATCH = (SOURCE_USER_PROPERTY.NAME === TARGET_USER_PROPERTY.NAME) &&
                                        !(
                                            SOURCE_USER_PROPERTY.TO?.length ||
                                            SOURCE_USER_PROPERTY.FROM?.length ||
                                            TARGET_USER_PROPERTY.TO?.length ||
                                            TARGET_USER_PROPERTY.FROM?.length
                                        );
                                        const SOURCE_TO_TARGET = Array.isArray(SOURCE_USER_PROPERTY.TO) && SOURCE_USER_PROPERTY.TO.includes(TARGET_USER_PROPERTY.NAME);
                                        const SOURCE_FROM_TARGET = Array.isArray(SOURCE_USER_PROPERTY.FROM) && SOURCE_USER_PROPERTY.FROM.includes(TARGET_USER_PROPERTY.NAME);
                                        const TARGET_TO_SOURCE = Array.isArray(TARGET_USER_PROPERTY.TO) && TARGET_USER_PROPERTY.TO.includes(SOURCE_USER_PROPERTY.NAME);
                                        const TARGET_FROM_SOURCE = Array.isArray(TARGET_USER_PROPERTY.FROM) && TARGET_USER_PROPERTY.FROM.includes(SOURCE_USER_PROPERTY.NAME);

                                        if (BOTH_NAME_MATCH || SOURCE_TO_TARGET || SOURCE_FROM_TARGET || TARGET_TO_SOURCE || TARGET_FROM_SOURCE)
                                        {
                                            NEXT_HOVERED_ANCHOR_INDEX = TARGET_ANCHOR_INDEX;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if (NEXT_HOVERED_ANCHOR_INDEX !== INTERACTION_CANVAS.HOVERED_ANCHOR_INDEX)
                {
                    INTERACTION_CANVAS.HOVERED_ANCHOR_INDEX = NEXT_HOVERED_ANCHOR_INDEX;
                    INTERACTION_CANVAS.REDRAW = true;
                    this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                    this.PLUGIN_UPDATE();
                }
                return;
            }

            if (POINTER_EVENT.buttons !== 0)
            {
                return;
            }

            // Keep crosshair cursor and skip hover highlights while scissor mode is active
            if (this.RUNTIME.CANVAS_PIPELINE.SCISSORS)
            {
                return;
            }

            let TARGET_CANVAS_INSTANCE = null;
            for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
            {
                if (
                    CANVAS_INSTANCE.VIEW &&
                    CANVAS_INSTANCE.VIEW.canvas &&
                    CANVAS_INSTANCE.VIEW.canvas.wrapperEl &&
                    CANVAS_INSTANCE.VIEW.canvas.wrapperEl.contains(POINTER_EVENT.target)
                )
                {
                    TARGET_CANVAS_INSTANCE = CANVAS_INSTANCE;
                    break;
                }
            }

            // Clear hover state on any inactive canvas views
            for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
            {
                if (CANVAS_INSTANCE === TARGET_CANVAS_INSTANCE)
                {
                    continue;
                }

                if (CANVAS_INSTANCE.HOVERED_ANCHOR_INDEX !== -1 || CANVAS_INSTANCE.HOVERED_WIRE_INDEX !== -1)
                {
                    CANVAS_INSTANCE.HOVERED_ANCHOR_INDEX = -1;
                    CANVAS_INSTANCE.HOVERED_WIRE_INDEX = -1;
                    if (CANVAS_INSTANCE.VIEW && CANVAS_INSTANCE.VIEW.canvas && CANVAS_INSTANCE.VIEW.canvas.wrapperEl)
                    {
                        CANVAS_INSTANCE.VIEW.canvas.wrapperEl.style.cursor = "";
                    }
                    CANVAS_INSTANCE.REDRAW = true;
                    this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                }
            }

            if (TARGET_CANVAS_INSTANCE)
            {
                let NEXT_HOVERED_ANCHOR_INDEX = -1;
                let NEXT_HOVERED_WIRE_INDEX = -1;
                const WRAPPER_ELEMENT = TARGET_CANVAS_INSTANCE.VIEW.canvas.wrapperEl;

                if (!(POINTER_EVENT.target && POINTER_EVENT.target.closest && POINTER_EVENT.target.closest(".canvas-node")))
                {
                    const WRAPPER_BOUNDING_BOX = WRAPPER_ELEMENT.getBoundingClientRect();
                    const POINTER_SCREEN_X = Math.floor(POINTER_EVENT.clientX - WRAPPER_BOUNDING_BOX.left);
                    const POINTER_SCREEN_Y = Math.floor(POINTER_EVENT.clientY - WRAPPER_BOUNDING_BOX.top);

                    const OUTPUT_ANCHOR_INDEX_LAYER = TARGET_CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER;
                    if (
                        OUTPUT_ANCHOR_INDEX_LAYER &&
                        POINTER_SCREEN_X >= 0 &&
                        POINTER_SCREEN_Y >= 0 &&
                        POINTER_SCREEN_X < OUTPUT_ANCHOR_INDEX_LAYER.width &&
                        POINTER_SCREEN_Y < OUTPUT_ANCHOR_INDEX_LAYER.height
                    )
                    {
                        const ANCHOR_PIXEL_DATA = OUTPUT_ANCHOR_INDEX_LAYER
                            .getContext("2d", { willReadFrequently: true })
                            .getImageData(POINTER_SCREEN_X, POINTER_SCREEN_Y, 1, 1)
                            .data;

                        if (ANCHOR_PIXEL_DATA[3] > 0)
                        {
                            const ANCHOR_COLOUR_INTEGER = (ANCHOR_PIXEL_DATA[0] << 16) | (ANCHOR_PIXEL_DATA[1] << 8) | ANCHOR_PIXEL_DATA[2];
                            if (ANCHOR_COLOUR_INTEGER !== 0)
                            {
                                const ANCHOR_INDEX = (Math.imul(ANCHOR_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
                                if (ANCHOR_INDEX >= 0 && ANCHOR_INDEX < TARGET_CANVAS_INSTANCE.ANCHORS.length)
                                {
                                    NEXT_HOVERED_ANCHOR_INDEX = ANCHOR_INDEX;
                                }
                            }
                        }
                    }

                    const OUTPUT_WIRE_INDEX_LAYER = TARGET_CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER;
                    if (
                        NEXT_HOVERED_ANCHOR_INDEX === -1 &&
                        OUTPUT_WIRE_INDEX_LAYER &&
                        POINTER_SCREEN_X >= 0 &&
                        POINTER_SCREEN_Y >= 0 &&
                        POINTER_SCREEN_X < OUTPUT_WIRE_INDEX_LAYER.width &&
                        POINTER_SCREEN_Y < OUTPUT_WIRE_INDEX_LAYER.height
                    )
                    {
                        const WIRE_PIXEL_DATA = OUTPUT_WIRE_INDEX_LAYER
                            .getContext("2d", { willReadFrequently: true })
                            .getImageData(POINTER_SCREEN_X, POINTER_SCREEN_Y, 1, 1)
                            .data;

                        if (WIRE_PIXEL_DATA[3] > 0)
                        {
                            const WIRE_COLOUR_INTEGER = (WIRE_PIXEL_DATA[0] << 16) | (WIRE_PIXEL_DATA[1] << 8) | WIRE_PIXEL_DATA[2];
                            if (WIRE_COLOUR_INTEGER !== 0)
                            {
                                const WIRE_INDEX = (Math.imul(WIRE_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
                                if (WIRE_INDEX >= 0 && WIRE_INDEX < TARGET_CANVAS_INSTANCE.WIRES.length)
                                {
                                    NEXT_HOVERED_WIRE_INDEX = WIRE_INDEX;
                                }
                            }
                        }
                    }
                }

                if (NEXT_HOVERED_ANCHOR_INDEX !== -1 || NEXT_HOVERED_WIRE_INDEX !== -1)
                {
                    WRAPPER_ELEMENT.style.cursor = "pointer";
                }
                else
                {
                    WRAPPER_ELEMENT.style.cursor = "";
                }

                if (
                    NEXT_HOVERED_ANCHOR_INDEX !== TARGET_CANVAS_INSTANCE.HOVERED_ANCHOR_INDEX ||
                    NEXT_HOVERED_WIRE_INDEX !== TARGET_CANVAS_INSTANCE.HOVERED_WIRE_INDEX
                )
                {
                    TARGET_CANVAS_INSTANCE.HOVERED_ANCHOR_INDEX = NEXT_HOVERED_ANCHOR_INDEX;
                    TARGET_CANVAS_INSTANCE.HOVERED_WIRE_INDEX = NEXT_HOVERED_WIRE_INDEX;
                    TARGET_CANVAS_INSTANCE.REDRAW = true;
                    this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                }
            }

            if (this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING)
            {
                this.PLUGIN_UPDATE();
            }
        });

        // Finish scissor sweep or wire drag-to-connect on pointerup
        this.registerDomEvent(window, "pointerup", async (POINTER_EVENT) =>
        {
            if (this.RUNTIME.CANVAS_PIPELINE.SCISSOR_START_POINT)
            {
                const INTERACTION_CANVAS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_START_POINT = null;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_LAST_POINT = null;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS = null;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_PREVIEW_LINE = null;
                this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = null;

                if (INTERACTION_CANVAS && INTERACTION_CANVAS.MASTER_LAYERS && INTERACTION_CANVAS.MASTER_LAYERS.SCISSORS_PATH_LAYER)
                {
                    INTERACTION_CANVAS.MASTER_LAYERS.SCISSORS_PATH_LAYER.replaceChildren();
                }
                return;
            }

            if (!this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE)
            {
                return;
            }

            const INTERACTION_CANVAS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS;
            const SOURCE_ANCHOR_INDEX = this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX;

            this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE = false;
            this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX = -1;
            this.RUNTIME.CANVAS_PIPELINE.DRAG_CURRENT_SCREEN = null;
            this.RUNTIME.CANVAS_PIPELINE.DRAG_PREVIEW_PATH = null;
            this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = null;

            if (!INTERACTION_CANVAS)
            {
                return;
            }

            if (INTERACTION_CANVAS.MASTER_LAYERS && INTERACTION_CANVAS.MASTER_LAYERS.WIRE_DRAG_LAYER)
            {
                INTERACTION_CANVAS.MASTER_LAYERS.WIRE_DRAG_LAYER.replaceChildren();
            }

            INTERACTION_CANVAS.HOVERED_ANCHOR_INDEX = -1;
            INTERACTION_CANVAS.REDRAW = true;
            this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;

            if (
                SOURCE_ANCHOR_INDEX >= 0 &&
                SOURCE_ANCHOR_INDEX < INTERACTION_CANVAS.ANCHORS.length &&
                INTERACTION_CANVAS.VIEW &&
                INTERACTION_CANVAS.VIEW.canvas &&
                INTERACTION_CANVAS.VIEW.canvas.wrapperEl &&
                !(POINTER_EVENT.target && POINTER_EVENT.target.closest && POINTER_EVENT.target.closest(".canvas-node"))
            )
            {
                const WRAPPER_BOUNDING_BOX = INTERACTION_CANVAS.VIEW.canvas.wrapperEl.getBoundingClientRect();
                const POINTER_SCREEN_X = Math.floor(POINTER_EVENT.clientX - WRAPPER_BOUNDING_BOX.left);
                const POINTER_SCREEN_Y = Math.floor(POINTER_EVENT.clientY - WRAPPER_BOUNDING_BOX.top);
                const OUTPUT_ANCHOR_INDEX_LAYER = INTERACTION_CANVAS.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER;

                if (
                    OUTPUT_ANCHOR_INDEX_LAYER &&
                    POINTER_SCREEN_X >= 0 &&
                    POINTER_SCREEN_Y >= 0 &&
                    POINTER_SCREEN_X < OUTPUT_ANCHOR_INDEX_LAYER.width &&
                    POINTER_SCREEN_Y < OUTPUT_ANCHOR_INDEX_LAYER.height
                )
                {
                    const ANCHOR_PIXEL_DATA = OUTPUT_ANCHOR_INDEX_LAYER
                        .getContext("2d", { willReadFrequently: true })
                        .getImageData(POINTER_SCREEN_X, POINTER_SCREEN_Y, 1, 1)
                        .data;

                    if (ANCHOR_PIXEL_DATA[3] > 0)
                    {
                        const ANCHOR_COLOUR_INTEGER = (ANCHOR_PIXEL_DATA[0] << 16) | (ANCHOR_PIXEL_DATA[1] << 8) | ANCHOR_PIXEL_DATA[2];
                        if (ANCHOR_COLOUR_INTEGER !== 0)
                        {
                            const TARGET_ANCHOR_INDEX = (Math.imul(ANCHOR_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
                            if (TARGET_ANCHOR_INDEX >= 0 && TARGET_ANCHOR_INDEX < INTERACTION_CANVAS.ANCHORS.length)
                            {
                                const SOURCE_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[SOURCE_ANCHOR_INDEX];
                                const TARGET_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[TARGET_ANCHOR_INDEX];

                                if (SOURCE_ANCHOR_METADATA.NODE_ID !== TARGET_ANCHOR_METADATA.NODE_ID)
                                {
                                    const SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[SOURCE_ANCHOR_METADATA.PROPERTY_ID];
                                    const TARGET_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[TARGET_ANCHOR_METADATA.PROPERTY_ID];

                                    if (SOURCE_USER_PROPERTY && TARGET_USER_PROPERTY && SOURCE_USER_PROPERTY.FRONTMATTER_SYNC_ENABLED !== false)
                                    {
                                        const BOTH_NAME_MATCH = (SOURCE_USER_PROPERTY.NAME === TARGET_USER_PROPERTY.NAME) &&
                                        !(
                                            SOURCE_USER_PROPERTY.TO?.length ||
                                            SOURCE_USER_PROPERTY.FROM?.length ||
                                            TARGET_USER_PROPERTY.TO?.length ||
                                            TARGET_USER_PROPERTY.FROM?.length
                                        );
                                        const SOURCE_TO_TARGET = Array.isArray(SOURCE_USER_PROPERTY.TO) && SOURCE_USER_PROPERTY.TO.includes(TARGET_USER_PROPERTY.NAME);
                                        const SOURCE_FROM_TARGET = Array.isArray(SOURCE_USER_PROPERTY.FROM) && SOURCE_USER_PROPERTY.FROM.includes(TARGET_USER_PROPERTY.NAME);
                                        const TARGET_TO_SOURCE = Array.isArray(TARGET_USER_PROPERTY.TO) && TARGET_USER_PROPERTY.TO.includes(SOURCE_USER_PROPERTY.NAME);
                                        const TARGET_FROM_SOURCE = Array.isArray(TARGET_USER_PROPERTY.FROM) && TARGET_USER_PROPERTY.FROM.includes(SOURCE_USER_PROPERTY.NAME);

                                        if (BOTH_NAME_MATCH || SOURCE_TO_TARGET || SOURCE_FROM_TARGET || TARGET_TO_SOURCE || TARGET_FROM_SOURCE)
                                        {
                                            const SOURCE_ACTIVE_NODE = INTERACTION_CANVAS.ACTIVE_NODES[SOURCE_ANCHOR_METADATA.NODE_ID];
                                            const TARGET_ACTIVE_NODE = INTERACTION_CANVAS.ACTIVE_NODES[TARGET_ANCHOR_METADATA.NODE_ID];
                                            const SOURCE_FILE = INTERACTION_CANVAS.ALL_NODES[SOURCE_ACTIVE_NODE?.NODE_ID]?.NODE?.file;
                                            const TARGET_FILE = INTERACTION_CANVAS.ALL_NODES[TARGET_ACTIVE_NODE?.NODE_ID]?.NODE?.file;

                                            if (SOURCE_FILE && TARGET_FILE && SOURCE_FILE.extension === "md" && TARGET_FILE.extension === "md")
                                            {
                                                await this.app.fileManager.processFrontMatter(SOURCE_FILE, (FRONTMATTER) =>
                                                {
                                                    let VALUE_LIST = FRONTMATTER[SOURCE_USER_PROPERTY.NAME];
                                                    if (!Array.isArray(VALUE_LIST))
                                                    {
                                                        VALUE_LIST = [];
                                                    }
                                                    else
                                                    {
                                                        VALUE_LIST = [...VALUE_LIST];
                                                    }

                                                    let ALREADY_EXISTS = false;
                                                    for (const RAW_VALUE of VALUE_LIST)
                                                    {
                                                        if (typeof RAW_VALUE !== "string")
                                                        {
                                                            continue;
                                                        }
                                                        const WIKI_LINK = RAW_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                                        if (!WIKI_LINK)
                                                        {
                                                            continue;
                                                        }
                                                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), SOURCE_FILE.path);
                                                        if (RESOLVED_FILE && RESOLVED_FILE.path === TARGET_FILE.path)
                                                        {
                                                            ALREADY_EXISTS = true;
                                                            break;
                                                        }
                                                    }

                                                    if (!ALREADY_EXISTS)
                                                    {
                                                        const TARGET_LINK_TEXT = this.app.metadataCache.fileToLinktext(TARGET_FILE, SOURCE_FILE.path);
                                                        VALUE_LIST.push(`[[${TARGET_LINK_TEXT}]]`);
                                                        FRONTMATTER[SOURCE_USER_PROPERTY.NAME] = VALUE_LIST;
                                                    }
                                                });

                                                INTERACTION_CANVAS.REFRESH = true;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            await this.PLUGIN_UPDATE();
        });

        // Disconnect clicked wire if pointer moved less than 10px since pointerdown
        this.registerDomEvent(window, "click", async (CLICK_EVENT) =>
        {
            if (this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE || this.RUNTIME.CANVAS_PIPELINE.SCISSORS)
            {
                return;
            }

            const INTERACTION_CANVAS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS;
            const PRESSED_WIRE_INDEX = this.RUNTIME.CANVAS_PIPELINE.PRESSED_WIRE_INDEX;
            const POINTER_DOWN_SCREEN = this.RUNTIME.CANVAS_PIPELINE.POINTER_DOWN_SCREEN;

            this.RUNTIME.CANVAS_PIPELINE.PRESSED_WIRE_INDEX = -1;
            this.RUNTIME.CANVAS_PIPELINE.POINTER_DOWN_SCREEN = null;
            this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = null;

            if (!INTERACTION_CANVAS || PRESSED_WIRE_INDEX < 0 || !POINTER_DOWN_SCREEN)
            {
                return;
            }

            const POINTER_MOVE_DISTANCE = Math.hypot(
                CLICK_EVENT.clientX - POINTER_DOWN_SCREEN.X,
                CLICK_EVENT.clientY - POINTER_DOWN_SCREEN.Y
            );
            if (POINTER_MOVE_DISTANCE >= 10)
            {
                return;
            }

            if (
                !INTERACTION_CANVAS.VIEW ||
                !INTERACTION_CANVAS.VIEW.canvas ||
                !INTERACTION_CANVAS.VIEW.canvas.wrapperEl ||
                !INTERACTION_CANVAS.VIEW.canvas.wrapperEl.contains(CLICK_EVENT.target) ||
                (CLICK_EVENT.target && CLICK_EVENT.target.closest && CLICK_EVENT.target.closest(".canvas-node"))
            )
            {
                return;
            }

            const WRAPPER_ELEMENT = INTERACTION_CANVAS.VIEW.canvas.wrapperEl;
            const WRAPPER_BOUNDING_BOX = WRAPPER_ELEMENT.getBoundingClientRect();
            const CLICK_SCREEN_X = Math.floor(CLICK_EVENT.clientX - WRAPPER_BOUNDING_BOX.left);
            const CLICK_SCREEN_Y = Math.floor(CLICK_EVENT.clientY - WRAPPER_BOUNDING_BOX.top);
            const OUTPUT_WIRE_INDEX_LAYER = INTERACTION_CANVAS.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER;

            if (
                !OUTPUT_WIRE_INDEX_LAYER ||
                CLICK_SCREEN_X < 0 ||
                CLICK_SCREEN_Y < 0 ||
                CLICK_SCREEN_X >= OUTPUT_WIRE_INDEX_LAYER.width ||
                CLICK_SCREEN_Y >= OUTPUT_WIRE_INDEX_LAYER.height
            )
            {
                return;
            }

            const WIRE_PIXEL_DATA = OUTPUT_WIRE_INDEX_LAYER
                .getContext("2d", { willReadFrequently: true })
                .getImageData(CLICK_SCREEN_X, CLICK_SCREEN_Y, 1, 1)
                .data;

            if (WIRE_PIXEL_DATA[3] === 0)
            {
                return;
            }

            const WIRE_COLOUR_INTEGER = (WIRE_PIXEL_DATA[0] << 16) | (WIRE_PIXEL_DATA[1] << 8) | WIRE_PIXEL_DATA[2];
            if (WIRE_COLOUR_INTEGER === 0)
            {
                return;
            }

            const WIRE_INDEX = (Math.imul(WIRE_COLOUR_INTEGER, 0x8B2F51) & 0xFFFFFF) - 1;
            if (WIRE_INDEX !== PRESSED_WIRE_INDEX || WIRE_INDEX < 0 || WIRE_INDEX >= INTERACTION_CANVAS.WIRES.length)
            {
                return;
            }

            CLICK_EVENT.preventDefault();
            CLICK_EVENT.stopPropagation();

            const WIRE = INTERACTION_CANVAS.WIRES[WIRE_INDEX];
            const SOURCE_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[WIRE.SOURCE_ANCHOR_ID];
            const PARTNER_ANCHOR_METADATA = INTERACTION_CANVAS.ANCHORS[WIRE.PARTNER_ANCHOR_ID];

            if (!SOURCE_ANCHOR_METADATA || !PARTNER_ANCHOR_METADATA)
            {
                return;
            }

            const SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[SOURCE_ANCHOR_METADATA.PROPERTY_ID];
            const PARTNER_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[PARTNER_ANCHOR_METADATA.PROPERTY_ID];
            const SOURCE_ACTIVE_NODE = INTERACTION_CANVAS.ACTIVE_NODES[SOURCE_ANCHOR_METADATA.NODE_ID];
            const PARTNER_ACTIVE_NODE = INTERACTION_CANVAS.ACTIVE_NODES[PARTNER_ANCHOR_METADATA.NODE_ID];
            const SOURCE_FILE = INTERACTION_CANVAS.ALL_NODES[SOURCE_ACTIVE_NODE?.NODE_ID]?.NODE?.file;
            const PARTNER_FILE = INTERACTION_CANVAS.ALL_NODES[PARTNER_ACTIVE_NODE?.NODE_ID]?.NODE?.file;

            if (!SOURCE_FILE || !PARTNER_FILE)
            {
                return;
            }

            const WRITE_TASKS = [];

            if (SOURCE_USER_PROPERTY && SOURCE_USER_PROPERTY.FRONTMATTER_SYNC_ENABLED !== false)
            {
                const SOURCE_FRONTMATTER = this.app.metadataCache.getFileCache(SOURCE_FILE)?.frontmatter;
                if (SOURCE_FRONTMATTER && Array.isArray(SOURCE_FRONTMATTER[SOURCE_USER_PROPERTY.NAME]))
                {
                    let SOURCE_CONTAINS_LINK = false;
                    for (const RAW_VALUE of SOURCE_FRONTMATTER[SOURCE_USER_PROPERTY.NAME])
                    {
                        if (typeof RAW_VALUE !== "string")
                        {
                            continue;
                        }
                        const WIKI_LINK = RAW_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                        if (!WIKI_LINK)
                        {
                            continue;
                        }
                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), SOURCE_FILE.path);
                        if (RESOLVED_FILE && RESOLVED_FILE.path === PARTNER_FILE.path)
                        {
                            SOURCE_CONTAINS_LINK = true;
                            break;
                        }
                    }

                    if (SOURCE_CONTAINS_LINK)
                    {
                        WRITE_TASKS.push(
                            this.app.fileManager.processFrontMatter(SOURCE_FILE, (FRONTMATTER) =>
                            {
                                const CURRENT_VALUE = FRONTMATTER[SOURCE_USER_PROPERTY.NAME];
                                if (!Array.isArray(CURRENT_VALUE))
                                {
                                    return;
                                }
                                const FILTERED_LIST = [];
                                for (const RAW_VALUE of CURRENT_VALUE)
                                {
                                    let SHOULD_REMOVE = false;
                                    if (typeof RAW_VALUE === "string")
                                    {
                                        const WIKI_LINK = RAW_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                        if (WIKI_LINK)
                                        {
                                            const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), SOURCE_FILE.path);
                                            if (RESOLVED_FILE && RESOLVED_FILE.path === PARTNER_FILE.path)
                                            {
                                                SHOULD_REMOVE = true;
                                            }
                                        }
                                    }
                                    if (!SHOULD_REMOVE)
                                    {
                                        FILTERED_LIST.push(RAW_VALUE);
                                    }
                                }
                                FRONTMATTER[SOURCE_USER_PROPERTY.NAME] = FILTERED_LIST;
                            })
                        );
                    }
                }
            }

            if (PARTNER_USER_PROPERTY && PARTNER_USER_PROPERTY.FRONTMATTER_SYNC_ENABLED !== false)
            {
                const PARTNER_FRONTMATTER = this.app.metadataCache.getFileCache(PARTNER_FILE)?.frontmatter;
                if (PARTNER_FRONTMATTER && Array.isArray(PARTNER_FRONTMATTER[PARTNER_USER_PROPERTY.NAME]))
                {
                    let PARTNER_CONTAINS_LINK = false;
                    for (const RAW_VALUE of PARTNER_FRONTMATTER[PARTNER_USER_PROPERTY.NAME])
                    {
                        if (typeof RAW_VALUE !== "string")
                        {
                            continue;
                        }
                        const WIKI_LINK = RAW_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                        if (!WIKI_LINK)
                        {
                            continue;
                        }
                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), PARTNER_FILE.path);
                        if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                        {
                            PARTNER_CONTAINS_LINK = true;
                            break;
                        }
                    }

                    if (PARTNER_CONTAINS_LINK)
                    {
                        WRITE_TASKS.push(
                            this.app.fileManager.processFrontMatter(PARTNER_FILE, (FRONTMATTER) =>
                            {
                                const CURRENT_VALUE = FRONTMATTER[PARTNER_USER_PROPERTY.NAME];
                                if (!Array.isArray(CURRENT_VALUE))
                                {
                                    return;
                                }
                                const FILTERED_LIST = [];
                                for (const RAW_VALUE of CURRENT_VALUE)
                                {
                                    let SHOULD_REMOVE = false;
                                    if (typeof RAW_VALUE === "string")
                                    {
                                        const WIKI_LINK = RAW_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                        if (WIKI_LINK)
                                        {
                                            const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), PARTNER_FILE.path);
                                            if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                                            {
                                                SHOULD_REMOVE = true;
                                            }
                                        }
                                    }
                                    if (!SHOULD_REMOVE)
                                    {
                                        FILTERED_LIST.push(RAW_VALUE);
                                    }
                                }
                                FRONTMATTER[PARTNER_USER_PROPERTY.NAME] = FILTERED_LIST;
                            })
                        );
                    }
                }
            }

            if (WRITE_TASKS.length > 0)
            {
                await Promise.all(WRITE_TASKS);
                INTERACTION_CANVAS.HOVERED_WIRE_INDEX = -1;
                WRAPPER_ELEMENT.style.cursor = "";
                INTERACTION_CANVAS.REFRESH = true;
                this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                await this.PLUGIN_UPDATE();
            }
        }, { capture: true });

        // Cancel active scissor mode or wire drag when pressing Escape
        this.registerDomEvent(window, "keydown", (KEY_EVENT) =>
        {
            if (KEY_EVENT.key === "Escape" && this.RUNTIME.CANVAS_PIPELINE.SCISSORS)
            {
                this.RUNTIME.CANVAS_PIPELINE.SCISSORS = false;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_START_POINT = null;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_LAST_POINT = null;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_CUT_WIRE_KEYS = null;
                this.RUNTIME.CANVAS_PIPELINE.SCISSOR_PREVIEW_LINE = null;
                this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = null;

                for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
                {
                    if (CANVAS_INSTANCE.MASTER_LAYERS && CANVAS_INSTANCE.MASTER_LAYERS.SCISSORS_PATH_LAYER)
                    {
                        CANVAS_INSTANCE.MASTER_LAYERS.SCISSORS_PATH_LAYER.replaceChildren();
                    }
                    if (CANVAS_INSTANCE.VIEW && CANVAS_INSTANCE.VIEW.canvas && CANVAS_INSTANCE.VIEW.canvas.wrapperEl)
                    {
                        CANVAS_INSTANCE.VIEW.canvas.wrapperEl.style.cursor = "";
                    }
                }

                new Notice("NODE LINKS: Scissor tool deactivated");
                return;
            }

            if (KEY_EVENT.key === "Escape" && this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE)
            {
                const INTERACTION_CANVAS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS;
                this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE = false;
                this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX = -1;
                this.RUNTIME.CANVAS_PIPELINE.DRAG_CURRENT_SCREEN = null;
                this.RUNTIME.CANVAS_PIPELINE.DRAG_PREVIEW_PATH = null;
                this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS = null;

                if (INTERACTION_CANVAS)
                {
                    if (INTERACTION_CANVAS.MASTER_LAYERS && INTERACTION_CANVAS.MASTER_LAYERS.WIRE_DRAG_LAYER)
                    {
                        INTERACTION_CANVAS.MASTER_LAYERS.WIRE_DRAG_LAYER.replaceChildren();
                    }
                    INTERACTION_CANVAS.HOVERED_ANCHOR_INDEX = -1;
                    INTERACTION_CANVAS.REDRAW = true;
                    this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                    this.PLUGIN_UPDATE();
                }
            }
        });


        // Run initial canvas collection and update once workspace & metadataCache are loaded on open/reload
        this.app.workspace.onLayoutReady(async () => {
            // onLayoutReady
            //     - Once when obsidian finishes building the initial workspace layout on startup.     
            
            // Evaluate automated properties globally on startup alongside global frontmatter sync
            this.RUNTIME.AUTOMATED_PROPERTIES_GLOBAL_RUNNING = true;
            this.RUNTIME.FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING = true;
            this.RUNTIME.FRONTMATTER_LINK_SYNC_LOCAL_RUNNING = true;

            // Collect and render any initially visible canvas views on startup
            this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;

            await this.PLUGIN_UPDATE();
        });

    }

    onunload() {
        for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS) {
            // Cancel any pending refresh frame, index rebuild timer, and disconnect DOM observers on unload
            if (CANVAS_VIEW.REFRESH_ANIMATION_FRAME !== null && CANVAS_VIEW.REFRESH_ANIMATION_FRAME !== undefined)
            {
                cancelAnimationFrame(CANVAS_VIEW.REFRESH_ANIMATION_FRAME);
                CANVAS_VIEW.REFRESH_ANIMATION_FRAME = null;
            }
            if (CANVAS_VIEW.INDEX_REBUILD_TIMEOUT !== null && CANVAS_VIEW.INDEX_REBUILD_TIMEOUT !== undefined)
            {
                clearTimeout(CANVAS_VIEW.INDEX_REBUILD_TIMEOUT);
                CANVAS_VIEW.INDEX_REBUILD_TIMEOUT = null;
            }
            if (CANVAS_VIEW.CANVAS_OBSERVER)
            {
                CANVAS_VIEW.CANVAS_OBSERVER.disconnect();
                CANVAS_VIEW.CANVAS_OBSERVER = null;
            }
            // Disconnect pane ResizeObserver on plugin unload
            if (CANVAS_VIEW.RESIZE_OBSERVER)
            {
                CANVAS_VIEW.RESIZE_OBSERVER.disconnect();
                CANVAS_VIEW.RESIZE_OBSERVER = null;
            }
            if (CANVAS_VIEW.VIEW && CANVAS_VIEW.VIEW.canvas && CANVAS_VIEW.VIEW.canvas.wrapperEl)
            {
                CANVAS_VIEW.VIEW.canvas.wrapperEl.style.cursor = "";
            }

            const MASTER_LAYERS = CANVAS_VIEW.MASTER_LAYERS;
            // Remove mounted visible layers when plugin unloads
            if (MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER) MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER.remove();
            if (MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER) MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER.remove();
            // Remove OBSTACLES_MASK when mounted in debug mode
            if (MASTER_LAYERS.OBSTACLES_MASK) MASTER_LAYERS.OBSTACLES_MASK.remove();
            if (MASTER_LAYERS.OUTPUT_LAYER_RASTER) MASTER_LAYERS.OUTPUT_LAYER_RASTER.remove();
            if (MASTER_LAYERS.WIRE_DRAG_LAYER) MASTER_LAYERS.WIRE_DRAG_LAYER.remove();
            if (MASTER_LAYERS.SCISSORS_PATH_LAYER) MASTER_LAYERS.SCISSORS_PATH_LAYER.remove();
            if (MASTER_LAYERS.STATS_LAYER) MASTER_LAYERS.STATS_LAYER.remove();
        }
    }

    async LOAD_SETTINGS()
    {

        const CONFIG_FILE = await this.loadData() || null;

        // add data containers needed for plugin to work
        // Deep merge or shallow merge (Defaults first, then saved data overrides them)
        this.SETTINGS = Object.assign({}, DEFAULT_SETTINGS, CONFIG_FILE);
        this.SETTINGS.USER_PROPERTIES = structuredClone(
	        CONFIG_FILE?.USER_PROPERTIES || DEFAULT_SETTINGS.USER_PROPERTIES,
        );

        // Merge top-level VISUAL defaults and remove obsolete GLOBAL_SYNC_TOGGLES merge
        this.SETTINGS.VISUAL = Object.assign({}, DEFAULT_SETTINGS.VISUAL, CONFIG_FILE?.VISUAL);

        if (!Array.isArray(this.SETTINGS.USER_PROPERTIES)) {
            this.SETTINGS.USER_PROPERTIES = [];
        }

        // Backfill missing PROPERTY_TEMPLATE and nested VISUAL defaults on loaded user properties
        for (let PROPERTY_INDEX = 0; PROPERTY_INDEX < this.SETTINGS.USER_PROPERTIES.length; PROPERTY_INDEX++)
        {
            const SAVED_PROPERTY = this.SETTINGS.USER_PROPERTIES[PROPERTY_INDEX] || {};
            const MERGED_PROPERTY = Object.assign({}, structuredClone(PROPERTY_TEMPLATE), SAVED_PROPERTY);
            MERGED_PROPERTY.VISUAL = Object.assign({}, PROPERTY_TEMPLATE.VISUAL, SAVED_PROPERTY.VISUAL);
            this.SETTINGS.USER_PROPERTIES[PROPERTY_INDEX] = MERGED_PROPERTY;
        }

        // Clone and backfill IGNORED_FOLDERS and AUTOMATED_PROPERTIES from loaded config
        this.SETTINGS.IGNORED_FOLDERS = structuredClone(
            CONFIG_FILE?.IGNORED_FOLDERS || DEFAULT_SETTINGS.IGNORED_FOLDERS
        );
        if (!Array.isArray(this.SETTINGS.IGNORED_FOLDERS))
        {
            this.SETTINGS.IGNORED_FOLDERS = [];
        }

        this.SETTINGS.AUTOMATED_PROPERTIES = structuredClone(
            CONFIG_FILE?.AUTOMATED_PROPERTIES || DEFAULT_SETTINGS.AUTOMATED_PROPERTIES
        );
        if (!Array.isArray(this.SETTINGS.AUTOMATED_PROPERTIES))
        {
            this.SETTINGS.AUTOMATED_PROPERTIES = [];
        }

        // Backfill missing AUTOMATED_PROPERTY_TEMPLATE defaults on loaded automated properties
        for (let AUTOMATED_INDEX = 0; AUTOMATED_INDEX < this.SETTINGS.AUTOMATED_PROPERTIES.length; AUTOMATED_INDEX++)
        {
            const SAVED_AUTOMATED_PROPERTY = this.SETTINGS.AUTOMATED_PROPERTIES[AUTOMATED_INDEX] || {};
            this.SETTINGS.AUTOMATED_PROPERTIES[AUTOMATED_INDEX] = Object.assign(
                {},
                structuredClone(AUTOMATED_PROPERTY_TEMPLATE),
                SAVED_AUTOMATED_PROPERTY
            );
        }

        // IF NO FILE EXISTED ON DISK: Write default settings to data.json now
        if (CONFIG_FILE == null) {
            console.log("NODE LINKS: Created initial config file on disk.");
            await this.SAVE_SETTINGS(); 
        }
        
    }

    async SAVE_SETTINGS() {
        await this.saveData(this.SETTINGS);
        await this.LOCAL_SYNC_BUFFER_UPDATE();
        // Flag active canvases to rebuild graph data and run CANVAS_UPDATE when settings change
        for (const CANVAS_VIEW of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS) {
            CANVAS_VIEW.RECALCULATE_GRAPH = true;
            CANVAS_VIEW.RECREATE_MASTER_LAYERS = true;
            // Flag canvas view for redraw refresh after settings change
            CANVAS_VIEW.REFRESH = true;
        }
        this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
        await this.PLUGIN_UPDATE();
    }

    // MAIN UPDATE LOOP
    // Central entry point that runs frontmatter synchronisation and canvas updates
    async PLUGIN_UPDATE() {

        // If a pass is already mid-await, exit; any flags raised by the caller will be picked up by the while loop
        if (this.RUNTIME.PLUGIN_UPDATE_RUNNING)
        {
            return;
        }

        this.RUNTIME.PLUGIN_UPDATE_RUNNING = true;

        try
        {
            do
            {
                // Snapshot and clear automated property and frontmatter trigger flags at the start of this pass before async awaits so concurrent hooks re-arm them cleanly for the next pass
                const RUN_AUTOMATED_PROPERTIES_GLOBAL = this.RUNTIME.AUTOMATED_PROPERTIES_GLOBAL_RUNNING;
                const RUN_AUTOMATED_PROPERTIES_LOCAL = this.RUNTIME.AUTOMATED_PROPERTIES_LOCAL_RUNNING;
                const RUN_FRONTMATTER_LINK_SYNC_GLOBAL = this.RUNTIME.FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING;
                const RUN_FRONTMATTER_LINK_SYNC_LOCAL = this.RUNTIME.FRONTMATTER_LINK_SYNC_LOCAL_RUNNING;

                // once updates are snapped for this pass turn off their flags before async awaits
                this.RUNTIME.AUTOMATED_PROPERTIES_GLOBAL_RUNNING = false;
                this.RUNTIME.AUTOMATED_PROPERTIES_LOCAL_RUNNING = false;
                this.RUNTIME.FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING = false;
                this.RUNTIME.FRONTMATTER_LINK_SYNC_LOCAL_RUNNING = false;

                // Evaluate automated properties before link sync and canvas update so calculated values are available immediately
                if (RUN_AUTOMATED_PROPERTIES_GLOBAL)
                {
                    // Clear any queued local files since global run covers the entire vault
                    this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES = [];
                    await this.AUTOMATED_PROPERTIES_UPDATE(true);
                }
                else if (RUN_AUTOMATED_PROPERTIES_LOCAL)
                {
                    await this.AUTOMATED_PROPERTIES_UPDATE(false);
                }

                // Await async frontmatter sync functions before proceeding to canvas update
                if (RUN_FRONTMATTER_LINK_SYNC_GLOBAL)
                {
                    await this.FRONTMATTER_LINK_SYNC_GLOBAL();
                }
                if (RUN_FRONTMATTER_LINK_SYNC_LOCAL)
                {
                    // LOCAL_SYNC_BUFFER_UPDATE is called inside FRONTMATTER_LINK_SYNC_LOCAL so PREVIOUS_VIEWS is not overwritten before diffing
                    await this.FRONTMATTER_LINK_SYNC_LOCAL();
                }

                // Snapshot and clear CANVAS_UPDATE_RUNNING right before the synchronous CANVAS_UPDATE call so mid-await canvas flags are consumed without an empty follow-up pass
                const RUN_CANVAS_UPDATE = this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING;
                this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = false;
                // per canvas view are turned of in the canvas update function

                // Check CANVAS_UPDATE_RUNNING snapshot for this pass
                if (RUN_CANVAS_UPDATE)
                {
                    this.CANVAS_UPDATE();
                }

                // Log which top-level update flags actually ran during this pass
                if (this.SETTINGS.DEBUG)
                {
                    console.log("[NODE LINKS DEBUG] PLUGIN_UPDATE FLAGS:",
                        {
                            AUTOMATED_PROPERTIES_GLOBAL_RUNNING: RUN_AUTOMATED_PROPERTIES_GLOBAL,
                            AUTOMATED_PROPERTIES_LOCAL_RUNNING: RUN_AUTOMATED_PROPERTIES_LOCAL,
                            FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING: RUN_FRONTMATTER_LINK_SYNC_GLOBAL,
                            FRONTMATTER_LINK_SYNC_LOCAL_RUNNING: RUN_FRONTMATTER_LINK_SYNC_LOCAL,
                            CANVAS_UPDATE_RUNNING: RUN_CANVAS_UPDATE
                        });
                }
            }
            while (
                this.RUNTIME.AUTOMATED_PROPERTIES_GLOBAL_RUNNING ||
                this.RUNTIME.AUTOMATED_PROPERTIES_LOCAL_RUNNING ||
                this.RUNTIME.FRONTMATTER_LINK_SYNC_GLOBAL_RUNNING ||
                this.RUNTIME.FRONTMATTER_LINK_SYNC_LOCAL_RUNNING ||
                this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING
            );
        }
        finally
        {
            // Always release the guard even if an error occurs so future updates are not blocked
            this.RUNTIME.PLUGIN_UPDATE_RUNNING = false;
        }

    }

    // Collect open markdown views and canvas markdown nodes with matching user properties into LOCAL_SYNC_BUFFER
    LOCAL_SYNC_BUFFER_UPDATE() {
        // Save the previous snapshot before rescanning open views
        this.RUNTIME.LOCAL_SYNC_BUFFER.PREVIOUS_VIEWS = this.RUNTIME.LOCAL_SYNC_BUFFER.ACTIVE_VIEWS;

        const USER_PROPERTIES = (this.SETTINGS.USER_PROPERTIES || []).filter(
            (PROPERTY) => PROPERTY.NAME && PROPERTY.ACTIVE === true && PROPERTY.FRONTMATTER_SYNC_ENABLED === true
        );

        // reset buffer
        const UPDATED_LOCAL_SYNC_BUFFER = [];
        // Track collected file paths so the same file open in multiple tabs/canvases is not buffered twice
        const COLLECTED_FILE_PATHS = new Set();
        // Track all open .md file paths even if they currently have no frontmatter or properties
        const OPEN_FILE_PATHS = new Set();

        // normal MD views
        const OPEN_MDS = this.app.workspace.getLeavesOfType("markdown");
        for (const MD of OPEN_MDS) {
            if (MD.view && MD.view.file && MD.view.file.extension === "md") {
                // Record file as open before checking frontmatter so cleared frontmatter is still treated as open
                OPEN_FILE_PATHS.add(MD.view.file.path);

                // Skip duplicate instances of the same file
                if (COLLECTED_FILE_PATHS.has(MD.view.file.path)) continue;

                // Load cached frontmatter for this markdown file
                const FRONTMATTER = this.app.metadataCache.getFileCache(MD.view.file)?.frontmatter;
                if (!FRONTMATTER) continue;

                COLLECTED_FILE_PATHS.add(MD.view.file.path);

                // Match frontmatter keys against enabled USER_PROPERTIES
                for (const property of USER_PROPERTIES) {
                    if (FRONTMATTER[property.NAME] === undefined) continue;

                    // Populate list links for this frontmatter property
                    let PROPERTY_LINKS = [];
                    if (Array.isArray(FRONTMATTER[property.NAME])) {
                        PROPERTY_LINKS = [...FRONTMATTER[property.NAME]];
                    }

                    UPDATED_LOCAL_SYNC_BUFFER.push(
                        {
                            ACTIVE_VIEW: MD.view,
                            FILE_NAME: MD.view.file.path,
                            PROPERTIES:
                            {
                                NAME: property.NAME,
                                LINKS: PROPERTY_LINKS
                            }
                        }
                    );
                }
            }
        }
        // normal md views collected

        // collect canvas views
        const OPEN_CANVASES = this.app.workspace.getLeavesOfType("canvas");
        for (const CANVAS of OPEN_CANVASES) {
            if (CANVAS.view && CANVAS.view.canvas && CANVAS.view.canvas.nodes) {
                for (const NODE of CANVAS.view.canvas.nodes.values()) {
                    if (NODE.file && NODE.file.extension === "md") {
                        // Record file as open before checking frontmatter so cleared frontmatter is still treated as open
                        OPEN_FILE_PATHS.add(NODE.file.path);

                        // Skip duplicate instances of the same file already collected from markdown views or another node
                        if (COLLECTED_FILE_PATHS.has(NODE.file.path)) continue;

                        // Load cached frontmatter for this canvas node's .md file
                        const FRONTMATTER = this.app.metadataCache.getFileCache(NODE.file)?.frontmatter;
                        if (!FRONTMATTER) continue;

                        COLLECTED_FILE_PATHS.add(NODE.file.path);

                        // Match frontmatter keys against enabled USER_PROPERTIES
                        for (const property of USER_PROPERTIES) {
                            if (FRONTMATTER[property.NAME] === undefined) continue;

                            let PROPERTY_LINKS = [];
                            if (Array.isArray(FRONTMATTER[property.NAME])) {
                                PROPERTY_LINKS = [...FRONTMATTER[property.NAME]];
                            }

                            UPDATED_LOCAL_SYNC_BUFFER.push(
                                {
                                    ACTIVE_VIEW: CANVAS.view,
                                    FILE_NAME: NODE.file.path,
                                    PROPERTIES:
                                    {
                                        NAME: property.NAME,
                                        LINKS: PROPERTY_LINKS
                                    }
                                });
                        }
                    }
                }
            }
        } // collected canvas views

        this.RUNTIME.LOCAL_SYNC_BUFFER.OPEN_FILE_PATHS = OPEN_FILE_PATHS;
        this.RUNTIME.LOCAL_SYNC_BUFFER.ACTIVE_VIEWS = UPDATED_LOCAL_SYNC_BUFFER;
    }


    // PROCESS 0:
    // AUTOMATED FRONTMATTER PROPERTIES
    // Sequentially evaluate user JS expressions for existing frontmatter properties on target .md files
    async AUTOMATED_PROPERTIES_UPDATE(IS_GLOBAL_RUN)
    {
        const ACTIVE_AUTOMATED_PROPERTIES = (this.SETTINGS.AUTOMATED_PROPERTIES || []).filter(
            (AUTOMATED_PROPERTY) => AUTOMATED_PROPERTY && AUTOMATED_PROPERTY.ACTIVE !== false && AUTOMATED_PROPERTY.NAME && AUTOMATED_PROPERTY.EXPRESSION && AUTOMATED_PROPERTY.EXPRESSION.trim() !== ""
        );

        // Drain queued local files even when no automated properties are active so stale files do not accumulate
        const QUEUED_FILES = this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES.splice(0, this.RUNTIME.AUTOMATED_PROPERTIES_PENDING_FILES.length);

        if (ACTIVE_AUTOMATED_PROPERTIES.length === 0)
        {
            return;
        }

        // Compile each active automated property expression once for this pass
        const COMPILED_AUTOMATED_PROPERTIES = [];
        for (const AUTOMATED_PROPERTY of ACTIVE_AUTOMATED_PROPERTIES)
        {
            try
            {
                const COMPILED_FUNCTION = new Function(
                    "FILE",
                    "FRONTMATTER",
                    "CURRENT_VALUE",
                    "APP",
                    "moment",
                    AUTOMATED_PROPERTY.EXPRESSION
                );
                COMPILED_AUTOMATED_PROPERTIES.push({
                    NAME: AUTOMATED_PROPERTY.NAME,
                    COMPILED_FUNCTION: COMPILED_FUNCTION
                });
            }
            catch (COMPILE_ERROR)
            {
                console.error(`NODE LINKS: Syntax error in automated property "${AUTOMATED_PROPERTY.NAME}":`, COMPILE_ERROR);
                new Notice(`NODE LINKS: Syntax error in automated property "${AUTOMATED_PROPERTY.NAME}": ${COMPILE_ERROR.message}`);
            }
        }

        if (COMPILED_AUTOMATED_PROPERTIES.length === 0)
        {
            return;
        }

        // Collect unique target .md files for either global or local evaluation
        const TARGET_FILES_MAP = new Map();
        if (IS_GLOBAL_RUN)
        {
            const ALL_MD_FILES = this.app.vault.getMarkdownFiles();
            for (const MARKDOWN_FILE of ALL_MD_FILES)
            {
                TARGET_FILES_MAP.set(MARKDOWN_FILE.path, MARKDOWN_FILE);
            }
        }
        else
        {
            for (const QUEUED_FILE of QUEUED_FILES)
            {
                if (QUEUED_FILE && QUEUED_FILE.extension === "md")
                {
                    const LIVE_FILE = this.app.vault.getAbstractFileByPath(QUEUED_FILE.path);
                    if (LIVE_FILE && LIVE_FILE.extension === "md")
                    {
                        TARGET_FILES_MAP.set(LIVE_FILE.path, LIVE_FILE);
                    }
                }
            }
        }

        if (TARGET_FILES_MAP.size === 0)
        {
            return;
        }

        // Normalize ignored folder prefixes for path filtering
        const NORMALIZED_IGNORED_FOLDERS = [];
        for (const RAW_FOLDER of (this.SETTINGS.IGNORED_FOLDERS || []))
        {
            if (typeof RAW_FOLDER !== "string")
            {
                continue;
            }
            const CLEAN_FOLDER = RAW_FOLDER.trim().replace(/^\/+|\/+$/g, "");
            if (CLEAN_FOLDER.length > 0)
            {
                NORMALIZED_IGNORED_FOLDERS.push(CLEAN_FOLDER);
            }
        }

        // Deduplicate error Notices per property within a single pass while still logging every error to console
        const NOTIFIED_ERROR_PROPERTIES = new Set();

        for (const TARGET_FILE of TARGET_FILES_MAP.values())
        {
            // Skip files inside any configured ignored folder
            let IS_IGNORED_FILE = false;
            for (const IGNORED_FOLDER of NORMALIZED_IGNORED_FOLDERS)
            {
                if (TARGET_FILE.path === IGNORED_FOLDER || TARGET_FILE.path.startsWith(`${IGNORED_FOLDER}/`))
                {
                    IS_IGNORED_FILE = true;
                    break;
                }
            }
            if (IS_IGNORED_FILE)
            {
                continue;
            }

            const CACHED_FRONTMATTER = this.app.metadataCache.getFileCache(TARGET_FILE)?.frontmatter;
            if (!CACHED_FRONTMATTER)
            {
                continue;
            }

            // Build a mutable in-memory frontmatter copy (excluding Obsidian internal "position") so sequential expressions see updates from earlier properties
            const WORKING_FRONTMATTER = {};
            for (const [FRONTMATTER_KEY, FRONTMATTER_VALUE] of Object.entries(CACHED_FRONTMATTER))
            {
                if (FRONTMATTER_KEY === "position")
                {
                    continue;
                }
                WORKING_FRONTMATTER[FRONTMATTER_KEY] = structuredClone(FRONTMATTER_VALUE);
            }

            const PROPERTY_UPDATES = new Map();

            for (const COMPILED_PROPERTY of COMPILED_AUTOMATED_PROPERTIES)
            {
                // Only update values for properties that already exist in this file's frontmatter
                if (!Object.prototype.hasOwnProperty.call(WORKING_FRONTMATTER, COMPILED_PROPERTY.NAME))
                {
                    continue;
                }

                const CURRENT_VALUE = WORKING_FRONTMATTER[COMPILED_PROPERTY.NAME];
                let EVALUATED_VALUE;

                try
                {
                    EVALUATED_VALUE = COMPILED_PROPERTY.COMPILED_FUNCTION(
                        TARGET_FILE,
                        WORKING_FRONTMATTER,
                        CURRENT_VALUE,
                        this.app,
                        window.moment
                    );
                }
                catch (RUNTIME_ERROR)
                {
                    console.error(`NODE LINKS: Error evaluating automated property "${COMPILED_PROPERTY.NAME}" on "${TARGET_FILE.path}":`, RUNTIME_ERROR);
                    if (!NOTIFIED_ERROR_PROPERTIES.has(COMPILED_PROPERTY.NAME))
                    {
                        NOTIFIED_ERROR_PROPERTIES.add(COMPILED_PROPERTY.NAME);
                        new Notice(`NODE LINKS: Error in automated property "${COMPILED_PROPERTY.NAME}" (${TARGET_FILE.basename}): ${RUNTIME_ERROR.message}`);
                    }
                    continue;
                }

                // Skip writing and alert user if expression returned undefined
                if (EVALUATED_VALUE === undefined)
                {
                    console.error(`NODE LINKS: Automated property "${COMPILED_PROPERTY.NAME}" returned undefined on "${TARGET_FILE.path}". Frontmatter left untouched.`);
                    if (!NOTIFIED_ERROR_PROPERTIES.has(COMPILED_PROPERTY.NAME))
                    {
                        NOTIFIED_ERROR_PROPERTIES.add(COMPILED_PROPERTY.NAME);
                        new Notice(`NODE LINKS: Automated property "${COMPILED_PROPERTY.NAME}" returned undefined on "${TARGET_FILE.basename}".`);
                    }
                    continue;
                }

                // Compare previous and evaluated values (supporting primitives, arrays, and objects) to avoid unnecessary writes
                let VALUES_ARE_EQUAL = false;
                if (CURRENT_VALUE === EVALUATED_VALUE)
                {
                    VALUES_ARE_EQUAL = true;
                }
                else if (
                    typeof CURRENT_VALUE === "object" &&
                    CURRENT_VALUE !== null &&
                    typeof EVALUATED_VALUE === "object" &&
                    EVALUATED_VALUE !== null
                )
                {
                    try
                    {
                        if (JSON.stringify(CURRENT_VALUE) === JSON.stringify(EVALUATED_VALUE))
                        {
                            VALUES_ARE_EQUAL = true;
                        }
                    }
                    catch (SERIALIZE_ERROR)
                    {
                        VALUES_ARE_EQUAL = false;
                    }
                }

                if (!VALUES_ARE_EQUAL)
                {
                    let CLONED_VALUE = EVALUATED_VALUE;
                    if (typeof EVALUATED_VALUE === "object" && EVALUATED_VALUE !== null)
                    {
                        CLONED_VALUE = structuredClone(EVALUATED_VALUE);
                    }
                    WORKING_FRONTMATTER[COMPILED_PROPERTY.NAME] = CLONED_VALUE;
                    PROPERTY_UPDATES.set(COMPILED_PROPERTY.NAME, CLONED_VALUE);
                }
            }

            if (PROPERTY_UPDATES.size > 0)
            {
                // Mark path before writing so the immediate metadataCache echo does not re-trigger automated property evaluation
                this.RUNTIME.AUTOMATED_SELF_WRITE_PATHS.add(TARGET_FILE.path);

                await this.app.fileManager.processFrontMatter(TARGET_FILE, (FRONTMATTER) =>
                {
                    for (const [PROPERTY_NAME, UPDATED_VALUE] of PROPERTY_UPDATES.entries())
                    {
                        if (typeof UPDATED_VALUE === "object" && UPDATED_VALUE !== null)
                        {
                            FRONTMATTER[PROPERTY_NAME] = structuredClone(UPDATED_VALUE);
                        }
                        else
                        {
                            FRONTMATTER[PROPERTY_NAME] = UPDATED_VALUE;
                        }
                    }
                });
            }
        }
    }

    // PROCESS 1:
    // FRONT MATTER SYNCHRONISATION 

    // A - Synchronise all .md user properties globally
    async FRONTMATTER_LINK_SYNC_GLOBAL ()
    {
        // -------------------------------------------------

        // this process runs whenever the app loads or reloads, AND on user set hotkey

        // for every MD file in the vault find which files have the user properties by name 
        // then find if they have any valid values [[wikilinks]] to other existing nodes that also hav thesame user property by TO FROM property if so then add the backlink
        // All link synchronisation is bi-directional in a sense that any user property that must be synced is just going to add link and backlink on the objects that have the matching frontmatter links based on TO and FROM filtering
        // THIS LOOP IS SLOWER BEACUSE IT'S A GLOBAL SYNC

        // this global process only ADDS missing links

        // -------------------------------------------------

        // Reset global sync statistics counters for this run
        this.RUNTIME.STATS.ALREADY_LINKED = [];
        this.RUNTIME.STATS.NEWLY_LINKED = [];


        // USER PROPERTIES TO SYNC
        const USER_PROPERTIES_TO_SYNC = (this.SETTINGS.USER_PROPERTIES || []).filter(
            (PROPERTY) => PROPERTY.NAME && PROPERTY.ACTIVE !== false && PROPERTY.FRONTMATTER_SYNC_ENABLED !== false
        );

        if (USER_PROPERTIES_TO_SYNC.length === 0) 
        {
        
            new Notice("NODE LINKS: No user properties have frontmatter sync enabled! No synchronisation needed!")
            return;
        }

        // >? FOR EVERY .md THAT HAS FRONTMATTER
        const ALL_MD_FILES = this.app.vault.getMarkdownFiles();
        for (const SOURCE_FILE of ALL_MD_FILES)
        {
            const SOURCE_FRONTMATTER =  this.app.metadataCache.getFileCache(SOURCE_FILE)?.frontmatter;

            if (!SOURCE_FRONTMATTER) continue;

            // Track properties on SOURCE_FILE that contain wikilinks to deleted/missing files
            const PROPERTIES_TO_CLEAN = new Set();

            // >? in the md files that have frontmatter 
            // >? FOR EVERY FRONTMATTER PROPERTY THAT MATCHES USER PROPERTY
            // filter by user properties to have only matching user proeprty values
            for (const SOURCE_PROPERTY of USER_PROPERTIES_TO_SYNC)
            {
                // user properties only work on List front matter so it's always an array of strings or something it should be wikilinks
                // it's literally either GENERAL: [] or GENERAL : - "[[Link]]" - "[[link]]"
                

                // >? IF THE PROPERTY MATCHES > get the values the wiki links
                const SOURCE_LINK_LIST = SOURCE_FRONTMATTER[SOURCE_PROPERTY.NAME];
                if (!Array.isArray(SOURCE_LINK_LIST) || SOURCE_LINK_LIST.length === 0) continue;


                for (const LINK of SOURCE_LINK_LIST)
                {
                    // >? IF PROPERTY HAS ANY WIKI LINKS
                    if (typeof LINK !== "string" ) continue;

                    const WIKI_LINK = LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);

                    if (!WIKI_LINK) continue;

                    

                    // > FIND the matching files
                    const PARTNER_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), SOURCE_FILE.path);



                    // If the wikilink target no longer exists in the vault (e.g. file was deleted), mark property for cleanup
                    if (!PARTNER_FILE || !this.app.vault.getAbstractFileByPath(PARTNER_FILE.path))
                    {
                        PROPERTIES_TO_CLEAN.add(SOURCE_PROPERTY.NAME);
                        continue;
                    }
                    

                    // Load the linked file's frontmatter to compare it's properties
                    const PARTNER_FRONTMATTER = this.app.metadataCache.getFileCache(PARTNER_FILE)?.frontmatter;
                    if (!PARTNER_FRONTMATTER) continue;

                    // >? CHECK THE PARNTER'S FRONTMATTER PROPERTIES
                    for (const PARTNER_PROPERTY of USER_PROPERTIES_TO_SYNC)
                    {
                        // Only add backlinks to notes that already have the compatible target property in frontmatter
                        if (PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME] === undefined) continue;
                        
                        // TO & FROM checks

                        // if their name match
                        const BOTH_NAME_MATCH = (SOURCE_PROPERTY.NAME === PARTNER_PROPERTY.NAME) &&
                        !(
                            SOURCE_PROPERTY.TO?.length ||
                            SOURCE_PROPERTY.FROM?.length ||
                            PARTNER_PROPERTY.TO?.length ||
                            PARTNER_PROPERTY.FROM?.length
                        );

                        // if source has the partner's name in TO
                        const SOURCE_TO_PARTNER = Array.isArray(SOURCE_PROPERTY.TO) && SOURCE_PROPERTY.TO.includes(PARTNER_PROPERTY.NAME);

                        // if SOURCE has the partner's name in FROM
                        const SOURCE_FROM_PARTNER = Array.isArray(SOURCE_PROPERTY.FROM) && SOURCE_PROPERTY.FROM.includes(PARTNER_PROPERTY.NAME);

                        // if PARTNER has source's name in TO
                        const PARTNER_TO_SOURCE = Array.isArray(PARTNER_PROPERTY.TO) && PARTNER_PROPERTY.TO.includes(SOURCE_PROPERTY.NAME);

                        // if PARTNER has source's name in FROM
                        const PARTNER_FROM_SOURCE = Array.isArray(PARTNER_PROPERTY.FROM) && PARTNER_PROPERTY.FROM.includes(SOURCE_PROPERTY.NAME);

                        // TO & FROM VALIDITY CHECK
                        if 
                        (   
                            !(SOURCE_TO_PARTNER || SOURCE_FROM_PARTNER || PARTNER_TO_SOURCE || PARTNER_FROM_SOURCE || BOTH_NAME_MATCH)
                        ) continue;

                        // >>> SYNCHRONISE BOTH WITH BI-DIRECTIONAL LINKS
                        // SOURCE <-> PARTNER
                        // check if one already has a link to another so there are no duplicates

                        // Treat an empty YAML property (null) as an empty array so backlinks can still be added
                        let PARTNER_LINK_LIST = PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME];// the values on the current properties the link of [[links]]
                        if (PARTNER_LINK_LIST === null)
                        {
                            PARTNER_LINK_LIST = [];
                        }
                        if (!Array.isArray(PARTNER_LINK_LIST)) continue;

                        // Check if PARTNER_LINK_LIST already links back to SOURCE_FILE
                        let ALREADY_HAS_BACKLINK = false;
                        for (const PARTNER_LINK of PARTNER_LINK_LIST)
                        {
                            if (typeof PARTNER_LINK !== "string") continue;

                            const PARTNER_WIKI_LINK = PARTNER_LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                            if (!PARTNER_WIKI_LINK) continue;

                            const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(PARTNER_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                            if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                            {
                                ALREADY_HAS_BACKLINK = true;
                                break;
                            }
                        }

                        const SOURCE_LINK_TEXT = this.app.metadataCache.fileToLinktext(SOURCE_FILE, PARTNER_FILE.path);
                        const BACKLINK_STRING = `[[${SOURCE_LINK_TEXT}]]`;


                        // Only write to PARTNER_FILE when the backlink is missing
                        if (!ALREADY_HAS_BACKLINK)
                        {
                            // Record newly linked pair for global sync stats
                            this.RUNTIME.STATS.NEWLY_LINKED.push(`${SOURCE_FILE.path} -> ${PARTNER_FILE.path}`);

                            await this.app.fileManager.processFrontMatter(PARTNER_FILE, (FRONTMATTER) =>
                            {
                                let CURRENT_PARTNER_LINKS = FRONTMATTER[PARTNER_PROPERTY.NAME];
                                if (!Array.isArray(CURRENT_PARTNER_LINKS))
                                {
                                    CURRENT_PARTNER_LINKS = [];
                                }

                                // Re-check live frontmatter inside processFrontMatter in case metadataCache has not refreshed yet
                                const UNIQUE_PARTNER_LINKS = [];
                                let LIVE_HAS_BACKLINK = false;
                                for (const PARTNER_VALUE of CURRENT_PARTNER_LINKS)
                                {
                                    if (!UNIQUE_PARTNER_LINKS.includes(PARTNER_VALUE))
                                    {
                                        UNIQUE_PARTNER_LINKS.push(PARTNER_VALUE);
                                    }

                                    if (typeof PARTNER_VALUE === "string")
                                    {
                                        const LIVE_WIKI_LINK = PARTNER_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                        if (LIVE_WIKI_LINK)
                                        {
                                            const LIVE_RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(LIVE_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                                            if (LIVE_RESOLVED_FILE && LIVE_RESOLVED_FILE.path === SOURCE_FILE.path)
                                            {
                                                LIVE_HAS_BACKLINK = true;
                                            }
                                        }
                                    }
                                }

                                if (!LIVE_HAS_BACKLINK)
                                {
                                    UNIQUE_PARTNER_LINKS.push(BACKLINK_STRING);
                                }

                                FRONTMATTER[PARTNER_PROPERTY.NAME] = UNIQUE_PARTNER_LINKS;
                            });
                        }
                        else
                        {
                            // Record already linked pair for global sync stats
                            this.RUNTIME.STATS.ALREADY_LINKED.push(`${SOURCE_FILE.path} <-> ${PARTNER_FILE.path}`);
                        }
                    }
                }
            }

            // Remove wikilinks pointing to deleted/missing files from SOURCE_FILE frontmatter
            if (PROPERTIES_TO_CLEAN.size > 0)
            {
                await this.app.fileManager.processFrontMatter(SOURCE_FILE, (FRONTMATTER) =>
                {
                    for (const PROPERTY_NAME of PROPERTIES_TO_CLEAN)
                    {
                        const CURRENT_SOURCE_LINKS = FRONTMATTER[PROPERTY_NAME];
                        if (!Array.isArray(CURRENT_SOURCE_LINKS)) continue;

                        const FILTERED_SOURCE_LINKS = [];
                        for (const LINK_VALUE of CURRENT_SOURCE_LINKS)
                        {
                            let SHOULD_REMOVE = false;
                            if (typeof LINK_VALUE === "string")
                            {
                                const LIVE_WIKI_LINK = LINK_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                if (LIVE_WIKI_LINK)
                                {
                                    const LIVE_RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(LIVE_WIKI_LINK[1].trim(), SOURCE_FILE.path);
                                    if (!LIVE_RESOLVED_FILE || !this.app.vault.getAbstractFileByPath(LIVE_RESOLVED_FILE.path))
                                    {
                                        SHOULD_REMOVE = true;
                                        this.RUNTIME.STATS.REMOVED_LINKS.push(`${SOURCE_FILE.path} -> ${LIVE_WIKI_LINK[1].trim()}`);
                                    }
                                }
                            }

                            if (!SHOULD_REMOVE)
                            {
                                FILTERED_SOURCE_LINKS.push(LINK_VALUE);
                            }
                        }

                        FRONTMATTER[PROPERTY_NAME] = FILTERED_SOURCE_LINKS;
                    }
                });
            }
        }

        // print to console the amount of already synced, newly synced, and removed links
        console.log(`Already Linked: ${this.RUNTIME.STATS.ALREADY_LINKED.length} \n=============\n Newly Linked: ${this.RUNTIME.STATS.NEWLY_LINKED.length} \n=============\n Removed Links: ${this.RUNTIME.STATS.REMOVED_LINKS.length}`);

    } // END OF FRONTMATTER_LINK_SYNC_GLOBAL


    // SYNCRONISE LINKS ON OBJECTS THAT ARE ACTIVELY BEING EDITED
    // Synchronise user properties but only on open objects and their linked partners
    // supports delition
    async FRONTMATTER_LINK_SYNC_LOCAL()
    {

        //Hooked to updates on active updates to currently open editable live files.

        // Whever user adds a link to another object - do the same thing just don't check all frontmatter cache but just the pair of nodes SOURCE + PARTNER to which this new [[wikilink]] is supposed to connect, if there is existing .md partner and it has the right user property based on TO & FROM directionality - add a backlink to matching frontmatter proeprty on partner - same as sync global
        // whever user REMOVES a wiki link from a property also REMOVE it from partner's matching property

        // Collect enabled user properties to synchronise
        const USER_PROPERTIES_TO_SYNC = (this.SETTINGS.USER_PROPERTIES || []).filter(
            (PROPERTY) => PROPERTY.NAME && PROPERTY.ACTIVE !== false && PROPERTY.FRONTMATTER_SYNC_ENABLED !== false
        );

        if (USER_PROPERTIES_TO_SYNC.length === 0)
        {
            return;
        }

        // Snapshot previous buffer and rescan open views into ACTIVE_VIEWS
        this.LOCAL_SYNC_BUFFER_UPDATE();

        // Collect partner buffer updates to apply at the end so sibling iterations stay isolated
        const PARTNER_BUFFER_UPDATES = [];

        // 1. Compare every current buffer entry against its previous snapshot (additions, removals, and link replacements)
        for (const CURRENT_ENTRY of this.RUNTIME.LOCAL_SYNC_BUFFER.ACTIVE_VIEWS)
        {
            let SOURCE_PROPERTY = null;
            for (const USER_PROPERTY of USER_PROPERTIES_TO_SYNC)
            {
                if (USER_PROPERTY.NAME === CURRENT_ENTRY.PROPERTIES.NAME)
                {
                    SOURCE_PROPERTY = USER_PROPERTY;
                    break;
                }
            }
            if (!SOURCE_PROPERTY) continue;

            const SOURCE_FILE = this.app.vault.getAbstractFileByPath(CURRENT_ENTRY.FILE_NAME);
            if (!SOURCE_FILE || SOURCE_FILE.extension !== "md") continue;

            let PREVIOUS_ENTRY = null;
            for (const BUFFER_ENTRY of this.RUNTIME.LOCAL_SYNC_BUFFER.PREVIOUS_VIEWS)
            {
                if (BUFFER_ENTRY.FILE_NAME === CURRENT_ENTRY.FILE_NAME && BUFFER_ENTRY.PROPERTIES.NAME === CURRENT_ENTRY.PROPERTIES.NAME)
                {
                    PREVIOUS_ENTRY = BUFFER_ENTRY;
                    break;
                }
            }

            let PREVIOUS_LINK_LIST = [];
            if (PREVIOUS_ENTRY && Array.isArray(PREVIOUS_ENTRY.PROPERTIES.LINKS))
            {
                PREVIOUS_LINK_LIST = PREVIOUS_ENTRY.PROPERTIES.LINKS;
            }

            let CURRENT_LINK_LIST = [];
            if (Array.isArray(CURRENT_ENTRY.PROPERTIES.LINKS))
            {
                CURRENT_LINK_LIST = CURRENT_ENTRY.PROPERTIES.LINKS;
            }

            // Full element-by-element comparison so replacing a link with the same list length is still detected
            let HAS_EXACT_MATCH = false;
            if (PREVIOUS_LINK_LIST.length === CURRENT_LINK_LIST.length)
            {
                HAS_EXACT_MATCH = true;
                for (let INDEX = 0; INDEX < CURRENT_LINK_LIST.length; INDEX++)
                {
                    if (PREVIOUS_LINK_LIST[INDEX] !== CURRENT_LINK_LIST[INDEX])
                    {
                        HAS_EXACT_MATCH = false;
                        break;
                    }
                }
            }
            if (HAS_EXACT_MATCH) continue;

            // Resolve previous wikilinks to target .md files keyed by resolved file path
            const PREVIOUS_PARTNER_FILES = new Map();
            for (const PREVIOUS_LINK of PREVIOUS_LINK_LIST)
            {
                if (typeof PREVIOUS_LINK !== "string") continue;

                const PREVIOUS_WIKI_LINK = PREVIOUS_LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                if (!PREVIOUS_WIKI_LINK) continue;

                const RESOLVED_PREVIOUS_FILE = this.app.metadataCache.getFirstLinkpathDest(PREVIOUS_WIKI_LINK[1].trim(), SOURCE_FILE.path);
                if (!RESOLVED_PREVIOUS_FILE || RESOLVED_PREVIOUS_FILE.extension !== "md" || RESOLVED_PREVIOUS_FILE.path === SOURCE_FILE.path) continue;

                PREVIOUS_PARTNER_FILES.set(RESOLVED_PREVIOUS_FILE.path, RESOLVED_PREVIOUS_FILE);
            }

            // Resolve current wikilinks to target .md files keyed by resolved file path
            const CURRENT_PARTNER_FILES = new Map();
            for (const CURRENT_LINK of CURRENT_LINK_LIST)
            {
                if (typeof CURRENT_LINK !== "string") continue;

                const CURRENT_WIKI_LINK = CURRENT_LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                if (!CURRENT_WIKI_LINK) continue;

                const RESOLVED_CURRENT_FILE = this.app.metadataCache.getFirstLinkpathDest(CURRENT_WIKI_LINK[1].trim(), SOURCE_FILE.path);
                if (!RESOLVED_CURRENT_FILE || RESOLVED_CURRENT_FILE.extension !== "md" || RESOLVED_CURRENT_FILE.path === SOURCE_FILE.path) continue;

                CURRENT_PARTNER_FILES.set(RESOLVED_CURRENT_FILE.path, RESOLVED_CURRENT_FILE);
            }

            // ADDITIONS: links present in current snapshot that were not in the previous snapshot
            for (const [PARTNER_PATH, PARTNER_FILE] of CURRENT_PARTNER_FILES.entries())
            {
                if (PREVIOUS_PARTNER_FILES.has(PARTNER_PATH)) continue;

                const PARTNER_FRONTMATTER = this.app.metadataCache.getFileCache(PARTNER_FILE)?.frontmatter;
                if (!PARTNER_FRONTMATTER) continue;

                for (const PARTNER_PROPERTY of USER_PROPERTIES_TO_SYNC)
                {
                    if (PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME] === undefined) continue;

                    // TO & FROM checks
                    const BOTH_NAME_MATCH = (SOURCE_PROPERTY.NAME === PARTNER_PROPERTY.NAME) &&
                    !(
                        SOURCE_PROPERTY.TO?.length ||
                        SOURCE_PROPERTY.FROM?.length ||
                        PARTNER_PROPERTY.TO?.length ||
                        PARTNER_PROPERTY.FROM?.length
                    );
                    const SOURCE_TO_PARTNER = Array.isArray(SOURCE_PROPERTY.TO) && SOURCE_PROPERTY.TO.includes(PARTNER_PROPERTY.NAME);
                    const SOURCE_FROM_PARTNER = Array.isArray(SOURCE_PROPERTY.FROM) && SOURCE_PROPERTY.FROM.includes(PARTNER_PROPERTY.NAME);
                    const PARTNER_TO_SOURCE = Array.isArray(PARTNER_PROPERTY.TO) && PARTNER_PROPERTY.TO.includes(SOURCE_PROPERTY.NAME);
                    const PARTNER_FROM_SOURCE = Array.isArray(PARTNER_PROPERTY.FROM) && PARTNER_PROPERTY.FROM.includes(SOURCE_PROPERTY.NAME);

                    if (!(SOURCE_TO_PARTNER || SOURCE_FROM_PARTNER || PARTNER_TO_SOURCE || PARTNER_FROM_SOURCE || BOTH_NAME_MATCH)) continue;

                    let PARTNER_LINK_LIST = PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME];
                    if (PARTNER_LINK_LIST === null)
                    {
                        PARTNER_LINK_LIST = [];
                    }
                    if (!Array.isArray(PARTNER_LINK_LIST)) continue;

                    let ALREADY_HAS_BACKLINK = false;
                    for (const PARTNER_LINK of PARTNER_LINK_LIST)
                    {
                        if (typeof PARTNER_LINK !== "string") continue;

                        const PARTNER_WIKI_LINK = PARTNER_LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                        if (!PARTNER_WIKI_LINK) continue;

                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(PARTNER_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                        if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                        {
                            ALREADY_HAS_BACKLINK = true;
                            break;
                        }
                    }

                    if (!ALREADY_HAS_BACKLINK)
                    {
                        const SOURCE_LINK_TEXT = this.app.metadataCache.fileToLinktext(SOURCE_FILE, PARTNER_FILE.path);
                        const BACKLINK_STRING = `[[${SOURCE_LINK_TEXT}]]`;
                        let UPDATED_PARTNER_LINKS = null;

                        await this.app.fileManager.processFrontMatter(PARTNER_FILE, (FRONTMATTER) =>
                        {
                            let CURRENT_PARTNER_LINKS = FRONTMATTER[PARTNER_PROPERTY.NAME];
                            if (!Array.isArray(CURRENT_PARTNER_LINKS))
                            {
                                CURRENT_PARTNER_LINKS = [];
                            }

                            const UNIQUE_PARTNER_LINKS = [];
                            let LIVE_HAS_BACKLINK = false;
                            for (const PARTNER_VALUE of CURRENT_PARTNER_LINKS)
                            {
                                if (!UNIQUE_PARTNER_LINKS.includes(PARTNER_VALUE))
                                {
                                    UNIQUE_PARTNER_LINKS.push(PARTNER_VALUE);
                                }

                                if (typeof PARTNER_VALUE === "string")
                                {
                                    const LIVE_WIKI_LINK = PARTNER_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                    if (LIVE_WIKI_LINK)
                                    {
                                        const LIVE_RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(LIVE_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                                        if (LIVE_RESOLVED_FILE && LIVE_RESOLVED_FILE.path === SOURCE_FILE.path)
                                        {
                                            LIVE_HAS_BACKLINK = true;
                                        }
                                    }
                                }
                            }

                            if (!LIVE_HAS_BACKLINK)
                            {
                                UNIQUE_PARTNER_LINKS.push(BACKLINK_STRING);
                            }

                            FRONTMATTER[PARTNER_PROPERTY.NAME] = UNIQUE_PARTNER_LINKS;
                            UPDATED_PARTNER_LINKS = [...UNIQUE_PARTNER_LINKS];
                        });

                        if (UPDATED_PARTNER_LINKS !== null)
                        {
                            PARTNER_BUFFER_UPDATES.push(
                            {
                                FILE_NAME: PARTNER_FILE.path,
                                PROPERTY_NAME: PARTNER_PROPERTY.NAME,
                                LINKS: UPDATED_PARTNER_LINKS
                            });
                        }
                    }
                }
            }

            // DELETIONS: links present in previous snapshot that were removed from current snapshot
            for (const [PARTNER_PATH, PARTNER_FILE] of PREVIOUS_PARTNER_FILES.entries())
            {
                if (CURRENT_PARTNER_FILES.has(PARTNER_PATH)) continue;

                const PARTNER_FRONTMATTER = this.app.metadataCache.getFileCache(PARTNER_FILE)?.frontmatter;
                if (!PARTNER_FRONTMATTER) continue;

                for (const PARTNER_PROPERTY of USER_PROPERTIES_TO_SYNC)
                {
                    if (PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME] === undefined) continue;

                    // TO & FROM checks
                    const BOTH_NAME_MATCH = (SOURCE_PROPERTY.NAME === PARTNER_PROPERTY.NAME) &&
                    !(
                        SOURCE_PROPERTY.TO?.length ||
                        SOURCE_PROPERTY.FROM?.length ||
                        PARTNER_PROPERTY.TO?.length ||
                        PARTNER_PROPERTY.FROM?.length
                    );
                    const SOURCE_TO_PARTNER = Array.isArray(SOURCE_PROPERTY.TO) && SOURCE_PROPERTY.TO.includes(PARTNER_PROPERTY.NAME);
                    const SOURCE_FROM_PARTNER = Array.isArray(SOURCE_PROPERTY.FROM) && SOURCE_PROPERTY.FROM.includes(PARTNER_PROPERTY.NAME);
                    const PARTNER_TO_SOURCE = Array.isArray(PARTNER_PROPERTY.TO) && PARTNER_PROPERTY.TO.includes(SOURCE_PROPERTY.NAME);
                    const PARTNER_FROM_SOURCE = Array.isArray(PARTNER_PROPERTY.FROM) && PARTNER_PROPERTY.FROM.includes(SOURCE_PROPERTY.NAME);

                    if (!(SOURCE_TO_PARTNER || SOURCE_FROM_PARTNER || PARTNER_TO_SOURCE || PARTNER_FROM_SOURCE || BOTH_NAME_MATCH)) continue;

                    const PARTNER_LINK_LIST = PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME];
                    if (!Array.isArray(PARTNER_LINK_LIST) || PARTNER_LINK_LIST.length === 0) continue;

                    let HAS_BACKLINK_TO_REMOVE = false;
                    for (const PARTNER_LINK of PARTNER_LINK_LIST)
                    {
                        if (typeof PARTNER_LINK !== "string") continue;

                        const PARTNER_WIKI_LINK = PARTNER_LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                        if (!PARTNER_WIKI_LINK) continue;

                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(PARTNER_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                        if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                        {
                            HAS_BACKLINK_TO_REMOVE = true;
                            break;
                        }
                    }

                    if (HAS_BACKLINK_TO_REMOVE)
                    {
                        let UPDATED_PARTNER_LINKS = null;

                        await this.app.fileManager.processFrontMatter(PARTNER_FILE, (FRONTMATTER) =>
                        {
                            const CURRENT_PARTNER_LINKS = FRONTMATTER[PARTNER_PROPERTY.NAME];
                            if (!Array.isArray(CURRENT_PARTNER_LINKS)) return;

                            const FILTERED_PARTNER_LINKS = [];
                            for (const PARTNER_VALUE of CURRENT_PARTNER_LINKS)
                            {
                                let SHOULD_REMOVE = false;
                                if (typeof PARTNER_VALUE === "string")
                                {
                                    const LIVE_WIKI_LINK = PARTNER_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                    if (LIVE_WIKI_LINK)
                                    {
                                        const LIVE_RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(LIVE_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                                        if (LIVE_RESOLVED_FILE && LIVE_RESOLVED_FILE.path === SOURCE_FILE.path)
                                        {
                                            SHOULD_REMOVE = true;
                                        }
                                    }
                                }

                                if (!SHOULD_REMOVE)
                                {
                                    FILTERED_PARTNER_LINKS.push(PARTNER_VALUE);
                                }
                            }

                            FRONTMATTER[PARTNER_PROPERTY.NAME] = FILTERED_PARTNER_LINKS;
                            UPDATED_PARTNER_LINKS = [...FILTERED_PARTNER_LINKS];
                        });

                        if (UPDATED_PARTNER_LINKS !== null)
                        {
                            PARTNER_BUFFER_UPDATES.push(
                            {
                                FILE_NAME: PARTNER_FILE.path,
                                PROPERTY_NAME: PARTNER_PROPERTY.NAME,
                                LINKS: UPDATED_PARTNER_LINKS
                            });
                        }
                    }
                }
            }
        }

        // 2. DELETED PROPERTIES: entries in PREVIOUS_VIEWS missing from ACTIVE_VIEWS while the file is still open
        for (const PREVIOUS_ENTRY of this.RUNTIME.LOCAL_SYNC_BUFFER.PREVIOUS_VIEWS)
        {
            let STILL_IN_ACTIVE_VIEWS = false;
            for (const CURRENT_ENTRY of this.RUNTIME.LOCAL_SYNC_BUFFER.ACTIVE_VIEWS)
            {
                if (CURRENT_ENTRY.FILE_NAME === PREVIOUS_ENTRY.FILE_NAME && CURRENT_ENTRY.PROPERTIES.NAME === PREVIOUS_ENTRY.PROPERTIES.NAME)
                {
                    STILL_IN_ACTIVE_VIEWS = true;
                    break;
                }
            }
            if (STILL_IN_ACTIVE_VIEWS) continue;

            // Skip files that were closed from views rather than having a property deleted
            if (!this.RUNTIME.LOCAL_SYNC_BUFFER.OPEN_FILE_PATHS.has(PREVIOUS_ENTRY.FILE_NAME)) continue;

            let SOURCE_PROPERTY = null;
            for (const USER_PROPERTY of USER_PROPERTIES_TO_SYNC)
            {
                if (USER_PROPERTY.NAME === PREVIOUS_ENTRY.PROPERTIES.NAME)
                {
                    SOURCE_PROPERTY = USER_PROPERTY;
                    break;
                }
            }
            if (!SOURCE_PROPERTY) continue;

            const SOURCE_FILE = this.app.vault.getAbstractFileByPath(PREVIOUS_ENTRY.FILE_NAME);
            if (!SOURCE_FILE || SOURCE_FILE.extension !== "md") continue;

            if (!Array.isArray(PREVIOUS_ENTRY.PROPERTIES.LINKS) || PREVIOUS_ENTRY.PROPERTIES.LINKS.length === 0) continue;

            // Resolve previous wikilinks from the deleted property
            const PREVIOUS_PARTNER_FILES = new Map();
            for (const PREVIOUS_LINK of PREVIOUS_ENTRY.PROPERTIES.LINKS)
            {
                if (typeof PREVIOUS_LINK !== "string") continue;

                const PREVIOUS_WIKI_LINK = PREVIOUS_LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                if (!PREVIOUS_WIKI_LINK) continue;

                const RESOLVED_PREVIOUS_FILE = this.app.metadataCache.getFirstLinkpathDest(PREVIOUS_WIKI_LINK[1].trim(), SOURCE_FILE.path);
                if (!RESOLVED_PREVIOUS_FILE || RESOLVED_PREVIOUS_FILE.extension !== "md" || RESOLVED_PREVIOUS_FILE.path === SOURCE_FILE.path) continue;

                PREVIOUS_PARTNER_FILES.set(RESOLVED_PREVIOUS_FILE.path, RESOLVED_PREVIOUS_FILE);
            }

            for (const [PARTNER_PATH, PARTNER_FILE] of PREVIOUS_PARTNER_FILES.entries())
            {
                const PARTNER_FRONTMATTER = this.app.metadataCache.getFileCache(PARTNER_FILE)?.frontmatter;
                if (!PARTNER_FRONTMATTER) continue;

                for (const PARTNER_PROPERTY of USER_PROPERTIES_TO_SYNC)
                {
                    if (PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME] === undefined) continue;

                    // TO & FROM checks
                    const BOTH_NAME_MATCH = (SOURCE_PROPERTY.NAME === PARTNER_PROPERTY.NAME) &&
                    !(
                        SOURCE_PROPERTY.TO?.length ||
                        SOURCE_PROPERTY.FROM?.length ||
                        PARTNER_PROPERTY.TO?.length ||
                        PARTNER_PROPERTY.FROM?.length
                    );
                    const SOURCE_TO_PARTNER = Array.isArray(SOURCE_PROPERTY.TO) && SOURCE_PROPERTY.TO.includes(PARTNER_PROPERTY.NAME);
                    const SOURCE_FROM_PARTNER = Array.isArray(SOURCE_PROPERTY.FROM) && SOURCE_PROPERTY.FROM.includes(PARTNER_PROPERTY.NAME);
                    const PARTNER_TO_SOURCE = Array.isArray(PARTNER_PROPERTY.TO) && PARTNER_PROPERTY.TO.includes(SOURCE_PROPERTY.NAME);
                    const PARTNER_FROM_SOURCE = Array.isArray(PARTNER_PROPERTY.FROM) && PARTNER_PROPERTY.FROM.includes(SOURCE_PROPERTY.NAME);

                    if (!(SOURCE_TO_PARTNER || SOURCE_FROM_PARTNER || PARTNER_TO_SOURCE || PARTNER_FROM_SOURCE || BOTH_NAME_MATCH)) continue;

                    const PARTNER_LINK_LIST = PARTNER_FRONTMATTER[PARTNER_PROPERTY.NAME];
                    if (!Array.isArray(PARTNER_LINK_LIST) || PARTNER_LINK_LIST.length === 0) continue;

                    let HAS_BACKLINK_TO_REMOVE = false;
                    for (const PARTNER_LINK of PARTNER_LINK_LIST)
                    {
                        if (typeof PARTNER_LINK !== "string") continue;

                        const PARTNER_WIKI_LINK = PARTNER_LINK.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                        if (!PARTNER_WIKI_LINK) continue;

                        const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(PARTNER_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                        if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                        {
                            HAS_BACKLINK_TO_REMOVE = true;
                            break;
                        }
                    }

                    if (HAS_BACKLINK_TO_REMOVE)
                    {
                        let UPDATED_PARTNER_LINKS = null;

                        await this.app.fileManager.processFrontMatter(PARTNER_FILE, (FRONTMATTER) =>
                        {
                            const CURRENT_PARTNER_LINKS = FRONTMATTER[PARTNER_PROPERTY.NAME];
                            if (!Array.isArray(CURRENT_PARTNER_LINKS)) return;

                            const FILTERED_PARTNER_LINKS = [];
                            for (const PARTNER_VALUE of CURRENT_PARTNER_LINKS)
                            {
                                let SHOULD_REMOVE = false;
                                if (typeof PARTNER_VALUE === "string")
                                {
                                    const LIVE_WIKI_LINK = PARTNER_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                    if (LIVE_WIKI_LINK)
                                    {
                                        const LIVE_RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(LIVE_WIKI_LINK[1].trim(), PARTNER_FILE.path);
                                        if (LIVE_RESOLVED_FILE && LIVE_RESOLVED_FILE.path === SOURCE_FILE.path)
                                        {
                                            SHOULD_REMOVE = true;
                                        }
                                    }
                                }

                                if (!SHOULD_REMOVE)
                                {
                                    FILTERED_PARTNER_LINKS.push(PARTNER_VALUE);
                                }
                            }

                            FRONTMATTER[PARTNER_PROPERTY.NAME] = FILTERED_PARTNER_LINKS;
                            UPDATED_PARTNER_LINKS = [...FILTERED_PARTNER_LINKS];
                        });

                        if (UPDATED_PARTNER_LINKS !== null)
                        {
                            PARTNER_BUFFER_UPDATES.push(
                            {
                                FILE_NAME: PARTNER_FILE.path,
                                PROPERTY_NAME: PARTNER_PROPERTY.NAME,
                                LINKS: UPDATED_PARTNER_LINKS
                            });
                        }
                    }
                }
            }
        }

        // 3. Apply partner buffer updates to ACTIVE_VIEWS so delayed metadataCache events on open partners see zero diff
        // for (const PARTNER_UPDATE of PARTNER_BUFFER_UPDATES)
        // {
        //     for (const PARTNER_BUFFER_ENTRY of this.RUNTIME.LOCAL_SYNC_BUFFER.ACTIVE_VIEWS)
        //     {
        //         if (PARTNER_BUFFER_ENTRY.FILE_NAME === PARTNER_UPDATE.FILE_NAME && PARTNER_BUFFER_ENTRY.PROPERTIES.NAME === PARTNER_UPDATE.PROPERTY_NAME)
        //         {
        //             PARTNER_BUFFER_ENTRY.PROPERTIES.LINKS = [...PARTNER_UPDATE.LINKS];
        //         }
        //     }
        // }

    }// END OF FRONTMATTER_LINK_SYNC_LOCAL

    // END OF FRONTMATTER SYNC 
    // ===== 00000 ===== 11111 ===== 22222 ===== 33333 ===== 44444 ===== 55555 =====

// CANVAS PIPELINE

    // CANVAS MAIN PIPELINE
    CANVAS_UPDATE()
    {

        // STAGE 0: COLLECT VISIBLE CANVAS INSTANCES
        // Snapshot previous active canvas instances so persistent DOM layers and state can be reused or cleaned up
        this.RUNTIME.CANVAS_PIPELINE.PREVIOUS_VIEWS = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS;

        const UPDATED_CANVAS_INSTANCES = [];
        const CANVAS_LEAVES = this.app.workspace.getLeavesOfType("canvas");

        for (const LEAF of CANVAS_LEAVES)
        {
            // Skip deferred (unloaded) background tabs
            if (LEAF.isDeferred) continue;

            const VIEW = LEAF.view;
            if (!VIEW || !VIEW.canvas) continue;

            // Only collect canvases currently visible/rendered on screen (split panes, popouts, etc.)
            if (!VIEW.containerEl || !VIEW.containerEl.isShown()) continue;

            // Reuse existing canvas entries if canvas is already active for persistent layers
            let REGISTERED_CANVAS_INSTANCE = null;
            for (const PREVIOUS_CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.PREVIOUS_VIEWS)
            {
                if (PREVIOUS_CANVAS_INSTANCE.VIEW === VIEW)
                {
                    REGISTERED_CANVAS_INSTANCE = PREVIOUS_CANVAS_INSTANCE;
                    break;
                }
            }

            // Track current canvas file path so switching .canvas file in an existing leaf triggers graph rebuild
            let CURRENT_CANVAS_FILE_PATH = "";
            if (VIEW.file && VIEW.file.path) {
                CURRENT_CANVAS_FILE_PATH = VIEW.file.path;
            }

            if (REGISTERED_CANVAS_INSTANCE) {
                if (REGISTERED_CANVAS_INSTANCE.CANVAS_FILE_PATH !== CURRENT_CANVAS_FILE_PATH) {
                    REGISTERED_CANVAS_INSTANCE.CANVAS_FILE_PATH = CURRENT_CANVAS_FILE_PATH;
                    // Reset per-node colour snapshots when switching to a different canvas file in the same leaf
                    REGISTERED_CANVAS_INSTANCE.NODE_COLOUR_SNAPSHOTS = new Map();
                    REGISTERED_CANVAS_INSTANCE.RECALCULATE_GRAPH = true;
                    REGISTERED_CANVAS_INSTANCE.REFRESH = true;
                }
                UPDATED_CANVAS_INSTANCES.push(REGISTERED_CANVAS_INSTANCE);
            }
            else if (REGISTERED_CANVAS_INSTANCE === null) {
                // Add fresh entry with RECREATE_MASTER_LAYERS and simplified MASTER_LAYERS (no background grid/gradient layers)
                const NEW_CANVAS_INSTANCE =
                {
                    VIEW: VIEW,
                    CANVAS_FILE_PATH: CURRENT_CANVAS_FILE_PATH,
                    RECALCULATE_GRAPH: true,
                    RECREATE_MASTER_LAYERS: true,
                    REFRESH: true,
                    REDRAW: true,
                    // Tracks whether hit-testing index layers need rebuilding after REFRESH or settled pan/zoom
                    REDRAW_INDEX_LAYERS: true,
                    INDEX_REBUILD_TIMEOUT: null,
                    HOVERED_ANCHOR_INDEX: -1,
                    HOVERED_WIRE_INDEX: -1,

                    // data for rendering
                    // Persistent graph containers rebuilt only when RECALCULATE_GRAPH is true
                    ALL_NODES: [],
                    ACTIVE_NODES: [],
                    ACTIVE_OBSTACLES: [],
                    // World-space container geometry cached in REFRESH so REDRAW can re-render containers during pan/zoom
                    CONTAINERS: [],
                    ANCHORS: [],
                    WIRES: [],

                    CANVAS_OBSERVER: null,
                    RESIZE_OBSERVER: null,
                    OBSERVED_NODE_ELEMENTS: new Set(),
                    // Per-node snapshots for two-way border colour sync without revert loops
                    NODE_COLOUR_SNAPSHOTS: new Map(),
                    REFRESH_ANIMATION_FRAME: null, // stores frame id

                    PREVIOUS_MASTER_LAYERS: [], // i wonder if i actually will need this or not
                    MASTER_LAYERS:
                    {
                        // Offscreen raster work buffers
                        OUTPUT_ANCHOR_INDEX_LAYER: null,
                        OUTPUT_WIRE_INDEX_LAYER: null,
                        ANCHOR_CONTAINER_LAYER_RASTER: null,
                        ANCHOR_LAYER_RASTER: null,
                        WIRE_LAYER_RASTER: null,
                        OBSTACLES_MASK: null,

                        // Visible mounted layers
                        OUTPUT_LAYER_RASTER: null,

                        // interactive svg layers with simple elements
                        WIRE_DRAG_LAYER: null,
                        SCISSORS_PATH_LAYER: null,

                        STATS_LAYER: null
                    },
                    STATS:
                    {
                        WIRES: [],
                        ANCHORS: [],
                        CONTAINERS: [],

                        FRAME_TIME: 0.0
                    }
                };

                // Observe canvasEl (pan/zoom -> REDRAW) and nodeEl (node move/resize -> REFRESH), coalesced per animation frame
                NEW_CANVAS_INSTANCE.CANVAS_OBSERVER = new MutationObserver((MUTATIONS_LIST) =>
                {
                    let HAS_NODE_MUTATION = false;
                    let HAS_VIEWPORT_MUTATION = false;

                    for (const MUTATION of MUTATIONS_LIST)
                    {
                        if (MUTATION.target === VIEW.canvas.canvasEl)
                        {
                            HAS_VIEWPORT_MUTATION = true;
                        }
                        else
                        {
                            HAS_NODE_MUTATION = true;
                        }
                    }

                    if (HAS_NODE_MUTATION)
                    {
                        NEW_CANVAS_INSTANCE.REFRESH = true;
                    }
                    else if (HAS_VIEWPORT_MUTATION)
                    {
                        NEW_CANVAS_INSTANCE.REDRAW = true;

                        // Debounce hit-testing index layer rebuild until pan/zoom settles
                        if (NEW_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT !== null)
                        {
                            clearTimeout(NEW_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT);
                        }
                        NEW_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT = setTimeout(() =>
                        {
                            NEW_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT = null;
                            NEW_CANVAS_INSTANCE.REDRAW_INDEX_LAYERS = true;
                            this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                            this.PLUGIN_UPDATE();
                        }, 150);
                    }

                    if (NEW_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME !== null)
                    {
                        return;
                    }

                    NEW_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME = requestAnimationFrame(() =>
                    {
                        NEW_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME = null;
                        this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                        this.PLUGIN_UPDATE();
                    });
                });

                if (VIEW.canvas.canvasEl)
                {
                    NEW_CANVAS_INSTANCE.CANVAS_OBSERVER.observe(VIEW.canvas.canvasEl, { attributes: true, attributeFilter: ["style"] });
                }

                for (const NODE of VIEW.canvas.nodes.values())
                {
                    if (NODE.nodeEl && !NEW_CANVAS_INSTANCE.OBSERVED_NODE_ELEMENTS.has(NODE.nodeEl))
                    {
                        NEW_CANVAS_INSTANCE.OBSERVED_NODE_ELEMENTS.add(NODE.nodeEl);
                        NEW_CANVAS_INSTANCE.CANVAS_OBSERVER.observe(NODE.nodeEl, { attributes: true, attributeFilter: ["style"] });
                    }
                }

                // Observe wrapperEl dimensions for split-pane dividers and sidebar resizes
                NEW_CANVAS_INSTANCE.RESIZE_OBSERVER = new ResizeObserver(() =>
                {
                    const WRAPPER_ELEMENT = VIEW.canvas.wrapperEl;
                    if (!WRAPPER_ELEMENT)
                    {
                        return;
                    }

                    const DEVICE_PIXEL_RATIO = window.devicePixelRatio || 1;
                    const TARGET_VIEW_WIDTH = Math.max(1, WRAPPER_ELEMENT.clientWidth);
                    const TARGET_VIEW_HEIGHT = Math.max(1, WRAPPER_ELEMENT.clientHeight);
                    const TARGET_RASTER_WIDTH = Math.max(1, Math.round(TARGET_VIEW_WIDTH * DEVICE_PIXEL_RATIO));
                    const TARGET_RASTER_HEIGHT = Math.max(1, Math.round(TARGET_VIEW_HEIGHT * DEVICE_PIXEL_RATIO));

                    const OUTPUT_LAYER_RASTER = NEW_CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_LAYER_RASTER;
                    const OUTPUT_ANCHOR_INDEX_LAYER = NEW_CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER;
                    const OUTPUT_WIRE_INDEX_LAYER = NEW_CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER;
                    if (
                        OUTPUT_LAYER_RASTER &&
                        OUTPUT_ANCHOR_INDEX_LAYER &&
                        OUTPUT_WIRE_INDEX_LAYER &&
                        OUTPUT_LAYER_RASTER.width === TARGET_RASTER_WIDTH &&
                        OUTPUT_LAYER_RASTER.height === TARGET_RASTER_HEIGHT &&
                        OUTPUT_ANCHOR_INDEX_LAYER.width === TARGET_VIEW_WIDTH &&
                        OUTPUT_ANCHOR_INDEX_LAYER.height === TARGET_VIEW_HEIGHT &&
                        OUTPUT_WIRE_INDEX_LAYER.width === TARGET_VIEW_WIDTH &&
                        OUTPUT_WIRE_INDEX_LAYER.height === TARGET_VIEW_HEIGHT
                    )
                    {
                        return;
                    }

                    NEW_CANVAS_INSTANCE.RECREATE_MASTER_LAYERS = true;
                    if (NEW_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME !== null)
                    {
                        return;
                    }

                    NEW_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME = requestAnimationFrame(() =>
                    {
                        NEW_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME = null;
                        // Pane resize only needs REDRAW + index rebuild using existing world geometry
                        NEW_CANVAS_INSTANCE.REDRAW = true;
                        NEW_CANVAS_INSTANCE.REDRAW_INDEX_LAYERS = true;
                        this.RUNTIME.CANVAS_PIPELINE.CANVAS_UPDATE_RUNNING = true;
                        this.PLUGIN_UPDATE();
                    });
                });

                if (VIEW.canvas.wrapperEl)
                {
                    NEW_CANVAS_INSTANCE.RESIZE_OBSERVER.observe(VIEW.canvas.wrapperEl);
                }

                UPDATED_CANVAS_INSTANCES.push(NEW_CANVAS_INSTANCE);
            }
        }

        // Remove mounted DOM layers for any canvas instance that was closed or switched to a background tab
        for (const PREVIOUS_CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.PREVIOUS_VIEWS)
        {
            let STILL_ACTIVE = false;
            for (const ACTIVE_CANVAS_INSTANCE of UPDATED_CANVAS_INSTANCES)
            {
                if (ACTIVE_CANVAS_INSTANCE.VIEW === PREVIOUS_CANVAS_INSTANCE.VIEW)
                {
                    STILL_ACTIVE = true;
                    break;
                }
            }

            if (!STILL_ACTIVE) {
                // Cancel pending animation frame, index rebuild timer, and disconnect observer when canvas tab closes or hides
                if (PREVIOUS_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME !== null && PREVIOUS_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME !== undefined)
                {
                    cancelAnimationFrame(PREVIOUS_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME);
                    PREVIOUS_CANVAS_INSTANCE.REFRESH_ANIMATION_FRAME = null;
                }
                if (PREVIOUS_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT !== null && PREVIOUS_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT !== undefined)
                {
                    clearTimeout(PREVIOUS_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT);
                    PREVIOUS_CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT = null;
                }
                // Disconnect canvas MutationObserver when canvas tab closes or hides
                if (PREVIOUS_CANVAS_INSTANCE.CANVAS_OBSERVER)
                {
                    PREVIOUS_CANVAS_INSTANCE.CANVAS_OBSERVER.disconnect();
                    PREVIOUS_CANVAS_INSTANCE.CANVAS_OBSERVER = null;
                }
                // Disconnect pane ResizeObserver when canvas tab closes or hides
                if (PREVIOUS_CANVAS_INSTANCE.RESIZE_OBSERVER)
                {
                    PREVIOUS_CANVAS_INSTANCE.RESIZE_OBSERVER.disconnect();
                    PREVIOUS_CANVAS_INSTANCE.RESIZE_OBSERVER = null;
                }

                const PREVIOUS_MASTER_LAYERS = PREVIOUS_CANVAS_INSTANCE.MASTER_LAYERS;
                if (PREVIOUS_MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER) PREVIOUS_MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER.remove();
                if (PREVIOUS_MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER) PREVIOUS_MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER.remove();
                // Remove OBSTACLES_MASK if it was mounted during DEBUG mode
                if (PREVIOUS_MASTER_LAYERS.OBSTACLES_MASK) PREVIOUS_MASTER_LAYERS.OBSTACLES_MASK.remove();
                if (PREVIOUS_MASTER_LAYERS.OUTPUT_LAYER_RASTER) PREVIOUS_MASTER_LAYERS.OUTPUT_LAYER_RASTER.remove();
                if (PREVIOUS_MASTER_LAYERS.WIRE_DRAG_LAYER) PREVIOUS_MASTER_LAYERS.WIRE_DRAG_LAYER.remove();
                if (PREVIOUS_MASTER_LAYERS.SCISSORS_PATH_LAYER) PREVIOUS_MASTER_LAYERS.SCISSORS_PATH_LAYER.remove();
                if (PREVIOUS_MASTER_LAYERS.STATS_LAYER) PREVIOUS_MASTER_LAYERS.STATS_LAYER.remove();
            }
        }

        this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS = UPDATED_CANVAS_INSTANCES;

        // FOR EVERY NODE IN THE CANVAS VIEW:
        // 1. FILTER GROUP BLOCKS OUT => ALL NON GROUPS ARE OBSTANCLES 
        // 2. CALCULATE CULLING FOR THE NON GROUP NODES:
        // 3. FILTER OUT BLOCKS THAT ARE NOT .MD FILES => STORE ALL MD FILES INTO ALL_NODES
        // 4. FILTER OUT FRONTMATTER PROPERTIES ON NODES => IF THEY HAVE ACTIVE USER PROPERTIES STORE INTO ACTIVE_NODES



        for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
        {

            if (!CANVAS_INSTANCE.VIEW || !CANVAS_INSTANCE.VIEW.canvas || !CANVAS_INSTANCE.VIEW.canvas.nodes ) continue;

            // Skip canvases that have no pending graph rebuild, layer recreation, refresh, redraw, or index rebuild so their FRAME_TIME is not overwritten
            if (!CANVAS_INSTANCE.RECALCULATE_GRAPH && !CANVAS_INSTANCE.RECREATE_MASTER_LAYERS && !CANVAS_INSTANCE.REFRESH && !CANVAS_INSTANCE.REDRAW && !CANVAS_INSTANCE.REDRAW_INDEX_LAYERS)
            {
                continue;
            }

            const FRAME_START_TIME = performance.now();

            // per-canvas refresh-runtime values
            // per-canvas refresh-runtime values
            let VIEWPORT_BOUNDING_BOX = null;
            if (typeof CANVAS_INSTANCE.VIEW.canvas.getViewportBBox === "function")
            {
                const RAW_VIEWPORT_BOUNDING_BOX = CANVAS_INSTANCE.VIEW.canvas.getViewportBBox(); // THE BOUNDING BOX NEEDS TO BE 1.5X size of the screen not 1x - for culling to not cut out objects right outside so we don't recull every small adjustement
                // Expand viewport bounding box by 0.25x on each edge so total culling area is 1.5x screen width and height
                if (RAW_VIEWPORT_BOUNDING_BOX)
                {
                    const VIEWPORT_WIDTH = RAW_VIEWPORT_BOUNDING_BOX.maxX - RAW_VIEWPORT_BOUNDING_BOX.minX;
                    const VIEWPORT_HEIGHT = RAW_VIEWPORT_BOUNDING_BOX.maxY - RAW_VIEWPORT_BOUNDING_BOX.minY;
                    const EXTRA_HALF_WIDTH = VIEWPORT_WIDTH * 0.35;
                    const EXTRA_HALF_HEIGHT = VIEWPORT_HEIGHT * 0.35;

                    VIEWPORT_BOUNDING_BOX =
                    {
                        minX: RAW_VIEWPORT_BOUNDING_BOX.minX - EXTRA_HALF_WIDTH,
                        maxX: RAW_VIEWPORT_BOUNDING_BOX.maxX + EXTRA_HALF_WIDTH,
                        minY: RAW_VIEWPORT_BOUNDING_BOX.minY - EXTRA_HALF_HEIGHT,
                        maxY: RAW_VIEWPORT_BOUNDING_BOX.maxY + EXTRA_HALF_HEIGHT
                    };
                }
            }

            // PREPARE STORAGE
            const UPDATED_ALL_NODES = [];
            const UPDATED_ACTIVE_NODES = [];
            const UPDATED_ACTIVE_OBSTACLES = [];

            if  ( CANVAS_INSTANCE.RECALCULATE_GRAPH) // GRAPH REFRESH UPDATE TOGGLE
            {

                for (const NODE of CANVAS_INSTANCE.VIEW.canvas.nodes.values())
                {

                    // prepare storage
                    const NODE_PROPERTIES = [];

                    // SKIP GROUPS
                    if
                    (
                        (typeof NODE.getData === "function" && NODE.getData()?.type === "group")
                        || (NODE.unknownData && NODE.unknownData.type === "group")
                    )
                    { continue; }

                    // Ensure newly added non-group nodes are also observed for live move/resize updates
                    if (CANVAS_INSTANCE.CANVAS_OBSERVER && NODE.nodeEl && !CANVAS_INSTANCE.OBSERVED_NODE_ELEMENTS.has(NODE.nodeEl))
                    {
                        CANVAS_INSTANCE.OBSERVED_NODE_ELEMENTS.add(NODE.nodeEl);
                        CANVAS_INSTANCE.CANVAS_OBSERVER.observe(NODE.nodeEl, { attributes: true, attributeFilter: ["style"] });
                    }

                    // CALCULATE WORLSPACE COORDINATES 
                    // AND CULLING

                    const NODE_WORLD_POSITION = {
                                                    X: NODE.x + ( NODE.width / 2 ), 
                                                    Y: NODE.y + ( NODE.height / 2 )   
                                                };
                    const NODE_WORLD_SIZE = {
                                                WIDTH: NODE.width,
                                                HEIGHT: NODE.height
                                            };

                    // CULLING CHECK
                    let IS_CULLED = false;
                    if 
                    (   VIEWPORT_BOUNDING_BOX && (
                            (NODE.x + NODE.width) < VIEWPORT_BOUNDING_BOX.minX ||
                            NODE.x > VIEWPORT_BOUNDING_BOX.maxX ||
                            (NODE.y + NODE.height) < VIEWPORT_BOUNDING_BOX.minY ||
                            NODE.y > VIEWPORT_BOUNDING_BOX.maxY
                        )
                    ) 
                    { IS_CULLED = true; }

                    // FILTER BY FRONTMATTER PROPERTIES
                    let NODE_FRONTMATTER = null;
                    if (NODE.file && NODE.file.extension === "md")
                    {
                        NODE_FRONTMATTER = this.app.metadataCache.getFileCache(NODE.file)?.frontmatter;
                    }

                    let IS_OBSTACLE = false; // this will skip the frontmatter check and simply assign the node to obstacles list

                    if (NODE_FRONTMATTER === undefined || NODE_FRONTMATTER === null ) 
                    { IS_OBSTACLE = true; }
                    else 
                    {
                        // FILTER BY USER PROPERTIES
                        for (let PROPERTY_INDEX = 0; PROPERTY_INDEX < this.SETTINGS.USER_PROPERTIES.length; PROPERTY_INDEX++ )
                        {

                            const USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[PROPERTY_INDEX];

                            if ( USER_PROPERTY && USER_PROPERTY.NAME && USER_PROPERTY.ACTIVE === true && NODE_FRONTMATTER[USER_PROPERTY.NAME] !== undefined )
                            {
                                NODE_PROPERTIES.push
                                (
                                    {
                                        PROPERTY_ID: PROPERTY_INDEX,
                                        PROPERTY_ACTIVE: USER_PROPERTY.ACTIVE,
                                        ANCHORS: []
                                    }
                                );
                            }
                        }
                    }

                    // CHOOSE WHERE TO STORE
                    let IS_ACTIVE = false;
                    if (NODE_PROPERTIES.length > 0)
                    { IS_ACTIVE = true } 
                    IS_OBSTACLE = true;


                    // store to ALL anyways 
                    UPDATED_ALL_NODES.push
                    (
                        {
                            NODE: NODE,
                            CULLED: IS_CULLED,
                            ACTIVE: IS_ACTIVE,
                            OBSTACLE: IS_OBSTACLE,
                            WORLD_POSITION: NODE_WORLD_POSITION,
                            WORLD_SIZE: NODE_WORLD_SIZE,
                            PROPERTIES: NODE_PROPERTIES

                        }

                    );

                }// end of per node

                CANVAS_INSTANCE.ALL_NODES = UPDATED_ALL_NODES;

                // work arrays update - for quicker rendering
                for ( let NODE_INDEX = 0; NODE_INDEX < CANVAS_INSTANCE.ALL_NODES.length; NODE_INDEX++ )
                {
                    const NODE_INSTANCE = CANVAS_INSTANCE.ALL_NODES[NODE_INDEX];

                    // store to 2 smaller arrays for quicker calculations
                    if (NODE_INSTANCE.ACTIVE)
                    {
                        UPDATED_ACTIVE_NODES.push
                        (
                            {
                                CULLED: NODE_INSTANCE.CULLED,
                                NODE_ID: NODE_INDEX,
                                WORLD_POSITION: NODE_INSTANCE.WORLD_POSITION,
                                WORLD_SIZE: NODE_INSTANCE.WORLD_SIZE,
                                PROPERTIES: NODE_INSTANCE.PROPERTIES
                            }
                        );
                    }

                    if (NODE_INSTANCE.OBSTACLE)
                    {
                        UPDATED_ACTIVE_OBSTACLES.push
                        (
                            {
                                CULLED: NODE_INSTANCE.CULLED,
                                NODE_ID: NODE_INDEX,
                                WORLD_POSITION: NODE_INSTANCE.WORLD_POSITION,
                                WORLD_SIZE: NODE_INSTANCE.WORLD_SIZE
                            }
                        );
                    }
                }

                CANVAS_INSTANCE.ACTIVE_OBSTACLES = UPDATED_ACTIVE_OBSTACLES;
                CANVAS_INSTANCE.ACTIVE_NODES = UPDATED_ACTIVE_NODES;

            } // GRAPH REBUILD LOOP END

            // RE-CREATE MASTER LAYER START

            const DEVICE_PIXEL_RATIO = window.devicePixelRatio || 1;
            // Force layer recreation if wrapperEl dimensions changed since the buffers were last sized
            const CURRENT_WRAPPER_ELEMENT = CANVAS_INSTANCE.VIEW.canvas.wrapperEl;
            if (
                CURRENT_WRAPPER_ELEMENT &&
                CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_LAYER_RASTER &&
                CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER &&
                CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER
            )
            {
                const EXPECTED_VIEW_WIDTH = Math.max(1, CURRENT_WRAPPER_ELEMENT.clientWidth);
                const EXPECTED_VIEW_HEIGHT = Math.max(1, CURRENT_WRAPPER_ELEMENT.clientHeight);
                const EXPECTED_RASTER_WIDTH = Math.max(1, Math.round(EXPECTED_VIEW_WIDTH * DEVICE_PIXEL_RATIO));
                const EXPECTED_RASTER_HEIGHT = Math.max(1, Math.round(EXPECTED_VIEW_HEIGHT * DEVICE_PIXEL_RATIO));

                if (
                    CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_LAYER_RASTER.width !== EXPECTED_RASTER_WIDTH ||
                    CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_LAYER_RASTER.height !== EXPECTED_RASTER_HEIGHT ||
                    CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER.width !== EXPECTED_VIEW_WIDTH ||
                    CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER.height !== EXPECTED_VIEW_HEIGHT ||
                    CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER.width !== EXPECTED_VIEW_WIDTH ||
                    CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER.height !== EXPECTED_VIEW_HEIGHT
                )
                {
                    CANVAS_INSTANCE.RECREATE_MASTER_LAYERS = true;
                }
            }

            // Rebuilds and resizes offscreen buffers and visible DOM layers on view creation, resize, tab layout change, or settings/debug change
            // Check RECREATE_MASTER_LAYERS directly so normal pan/zoom REFRESH frames reuse existing DOM layers
            if (CANVAS_INSTANCE.RECREATE_MASTER_LAYERS) {
                const MASTER_LAYERS = CANVAS_INSTANCE.MASTER_LAYERS;
                const WRAPPER_ELEMENT = CANVAS_INSTANCE.VIEW.canvas.wrapperEl;

                // Clean up existing mounted DOM layers before recreating
                if (MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER) MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER.remove();
                // Clean up wire index layer before recreating
                if (MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER) MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER.remove();
                // Clean up mounted OBSTACLES_MASK before recreating
                if (MASTER_LAYERS.OBSTACLES_MASK) MASTER_LAYERS.OBSTACLES_MASK.remove();
                if (MASTER_LAYERS.OUTPUT_LAYER_RASTER) MASTER_LAYERS.OUTPUT_LAYER_RASTER.remove();
                if (MASTER_LAYERS.WIRE_DRAG_LAYER) MASTER_LAYERS.WIRE_DRAG_LAYER.remove();
                if (MASTER_LAYERS.SCISSORS_PATH_LAYER) MASTER_LAYERS.SCISSORS_PATH_LAYER.remove();
                if (MASTER_LAYERS.STATS_LAYER) MASTER_LAYERS.STATS_LAYER.remove();

                // Reset all layer references before re-initializing
                MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER = null;
                MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER = null;
                MASTER_LAYERS.ANCHOR_CONTAINER_LAYER_RASTER = null;
                MASTER_LAYERS.ANCHOR_LAYER_RASTER = null;
                MASTER_LAYERS.WIRE_LAYER_RASTER = null;
                MASTER_LAYERS.OBSTACLES_MASK = null;
                MASTER_LAYERS.OUTPUT_LAYER_RASTER = null;
                MASTER_LAYERS.WIRE_DRAG_LAYER = null;
                MASTER_LAYERS.SCISSORS_PATH_LAYER = null;
                MASTER_LAYERS.STATS_LAYER = null;

                // Ensure newly recreated empty raster buffers and index layers are redrawn on this pass without forcing full graph REFRESH
                CANVAS_INSTANCE.REDRAW = true;
                CANVAS_INSTANCE.REDRAW_INDEX_LAYERS = true;


                if (WRAPPER_ELEMENT) {
                    const VIEW_WIDTH = Math.max(1, WRAPPER_ELEMENT.clientWidth);
                    const VIEW_HEIGHT = Math.max(1, WRAPPER_ELEMENT.clientHeight);
                    
                    const RASTER_WIDTH = Math.max(1, Math.round(VIEW_WIDTH * DEVICE_PIXEL_RATIO));
                    const RASTER_HEIGHT = Math.max(1, Math.round(VIEW_HEIGHT * DEVICE_PIXEL_RATIO));

                    // Non-visible offscreen index layer (1:1 CSS pixels for direct pointer lookup), mounted visibly during DEBUG
                    const OUTPUT_ANCHOR_INDEX_LAYER = document.createElement("canvas");
                    OUTPUT_ANCHOR_INDEX_LAYER.width = VIEW_WIDTH;
                    OUTPUT_ANCHOR_INDEX_LAYER.height = VIEW_HEIGHT;
                    OUTPUT_ANCHOR_INDEX_LAYER.getContext("2d", { willReadFrequently: true });
                    if (this.SETTINGS.DEBUG === true)
                    {
                        OUTPUT_ANCHOR_INDEX_LAYER.classList.add("NL_OUTPUT_ANCHOR_INDEX_LAYER");
                        OUTPUT_ANCHOR_INDEX_LAYER.style.position = "absolute";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.top = "0";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.left = "0";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.width = "100%";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.height = "100%";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.pointerEvents = "none";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.imageRendering = "pixelated";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.opacity = "0.9";
                        OUTPUT_ANCHOR_INDEX_LAYER.style.zIndex = "11";
                        WRAPPER_ELEMENT.appendChild(OUTPUT_ANCHOR_INDEX_LAYER);
                    }
                    MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER = OUTPUT_ANCHOR_INDEX_LAYER;

                    // Non-visible offscreen wire index layer (1:1 CSS pixels for direct wire lookup), mounted visibly during DEBUG
                    const OUTPUT_WIRE_INDEX_LAYER = document.createElement("canvas");
                    OUTPUT_WIRE_INDEX_LAYER.width = VIEW_WIDTH;
                    OUTPUT_WIRE_INDEX_LAYER.height = VIEW_HEIGHT;
                    OUTPUT_WIRE_INDEX_LAYER.getContext("2d", { willReadFrequently: true });
                    if (this.SETTINGS.DEBUG === true)
                    {
                        OUTPUT_WIRE_INDEX_LAYER.classList.add("NL_OUTPUT_WIRE_INDEX_LAYER");
                        OUTPUT_WIRE_INDEX_LAYER.style.position = "absolute";
                        OUTPUT_WIRE_INDEX_LAYER.style.top = "0";
                        OUTPUT_WIRE_INDEX_LAYER.style.left = "0";
                        OUTPUT_WIRE_INDEX_LAYER.style.width = "100%";
                        OUTPUT_WIRE_INDEX_LAYER.style.height = "100%";
                        OUTPUT_WIRE_INDEX_LAYER.style.pointerEvents = "none";
                        OUTPUT_WIRE_INDEX_LAYER.style.imageRendering = "pixelated";
                        OUTPUT_WIRE_INDEX_LAYER.style.opacity = "0.9";
                        OUTPUT_WIRE_INDEX_LAYER.style.zIndex = "11";
                        WRAPPER_ELEMENT.appendChild(OUTPUT_WIRE_INDEX_LAYER);
                    }
                    MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER = OUTPUT_WIRE_INDEX_LAYER;

                    // Offscreen obstacle mask buffer (2D raster opacity mask), mounted visibly during DEBUG
                    const OBSTACLES_MASK = document.createElement("canvas");
                    OBSTACLES_MASK.width = RASTER_WIDTH;
                    OBSTACLES_MASK.height = RASTER_HEIGHT;
                    if (this.SETTINGS.DEBUG === true)
                    {
                        OBSTACLES_MASK.classList.add("NL_OBSTACLES_MASK");
                        OBSTACLES_MASK.style.position = "absolute";
                        OBSTACLES_MASK.style.top = "0";
                        OBSTACLES_MASK.style.left = "0";
                        OBSTACLES_MASK.style.width = "100%";
                        OBSTACLES_MASK.style.height = "100%";
                        OBSTACLES_MASK.style.pointerEvents = "none";
                        OBSTACLES_MASK.style.opacity = "0.4";
                        OBSTACLES_MASK.style.zIndex = "11";
                        WRAPPER_ELEMENT.appendChild(OBSTACLES_MASK);
                    }
                    MASTER_LAYERS.OBSTACLES_MASK = OBSTACLES_MASK;

                    // Offscreen raster layers for containers, anchors, and wires prior to final compositing
                    const ANCHOR_CONTAINER_LAYER_RASTER = document.createElement("canvas");
                    ANCHOR_CONTAINER_LAYER_RASTER.width = RASTER_WIDTH;
                    ANCHOR_CONTAINER_LAYER_RASTER.height = RASTER_HEIGHT;
                    MASTER_LAYERS.ANCHOR_CONTAINER_LAYER_RASTER = ANCHOR_CONTAINER_LAYER_RASTER;

                    const ANCHOR_LAYER_RASTER = document.createElement("canvas");
                    ANCHOR_LAYER_RASTER.width = RASTER_WIDTH;
                    ANCHOR_LAYER_RASTER.height = RASTER_HEIGHT;
                    MASTER_LAYERS.ANCHOR_LAYER_RASTER = ANCHOR_LAYER_RASTER;

                    const WIRE_LAYER_RASTER = document.createElement("canvas");
                    WIRE_LAYER_RASTER.width = RASTER_WIDTH;
                    WIRE_LAYER_RASTER.height = RASTER_HEIGHT;
                    MASTER_LAYERS.WIRE_LAYER_RASTER = WIRE_LAYER_RASTER;


                    // Visible Layer 3: OUTPUT LAYER (raster composite)
                    const OUTPUT_LAYER_RASTER = document.createElement("canvas");
                    OUTPUT_LAYER_RASTER.classList.add("NL_OUTPUT_LAYER_RASTER");
                    OUTPUT_LAYER_RASTER.width = RASTER_WIDTH;
                    OUTPUT_LAYER_RASTER.height = RASTER_HEIGHT;
                    OUTPUT_LAYER_RASTER.style.position = "absolute";
                    OUTPUT_LAYER_RASTER.style.top = "0";
                    OUTPUT_LAYER_RASTER.style.left = "0";
                    OUTPUT_LAYER_RASTER.style.width = "100%";
                    OUTPUT_LAYER_RASTER.style.height = "100%";
                    OUTPUT_LAYER_RASTER.style.pointerEvents = "none";
                    OUTPUT_LAYER_RASTER.style.zIndex = "10";
                    WRAPPER_ELEMENT.appendChild(OUTPUT_LAYER_RASTER);
                    MASTER_LAYERS.OUTPUT_LAYER_RASTER = OUTPUT_LAYER_RASTER;

                    // Visible Layer 1: WIRE DRAG (interactive SVG atop output raster)
                    const WIRE_DRAG_LAYER = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                    WIRE_DRAG_LAYER.classList.add("NL_WIRE_DRAG_LAYER");
                    WIRE_DRAG_LAYER.style.position = "absolute";
                    WIRE_DRAG_LAYER.style.top = "0";
                    WIRE_DRAG_LAYER.style.left = "0";
                    WIRE_DRAG_LAYER.style.width = "100%";
                    WIRE_DRAG_LAYER.style.height = "100%";
                    WIRE_DRAG_LAYER.style.pointerEvents = "none";
                    WIRE_DRAG_LAYER.style.overflow = "visible";
                    WIRE_DRAG_LAYER.style.zIndex = "11";
                    WRAPPER_ELEMENT.appendChild(WIRE_DRAG_LAYER);
                    MASTER_LAYERS.WIRE_DRAG_LAYER = WIRE_DRAG_LAYER;

                    // Visible Layer 2: SCISSORS PATH (interactive SVG atop output raster)
                    const SCISSORS_PATH_LAYER = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                    SCISSORS_PATH_LAYER.classList.add("NL_SCISSORS_PATH_LAYER");
                    SCISSORS_PATH_LAYER.style.position = "absolute";
                    SCISSORS_PATH_LAYER.style.top = "0";
                    SCISSORS_PATH_LAYER.style.left = "0";
                    SCISSORS_PATH_LAYER.style.width = "100%";
                    SCISSORS_PATH_LAYER.style.height = "100%";
                    SCISSORS_PATH_LAYER.style.pointerEvents = "none";
                    SCISSORS_PATH_LAYER.style.overflow = "visible";
                    SCISSORS_PATH_LAYER.style.zIndex = "11";
                    WRAPPER_ELEMENT.appendChild(SCISSORS_PATH_LAYER);
                    MASTER_LAYERS.SCISSORS_PATH_LAYER = SCISSORS_PATH_LAYER;

                    // Visible Layer 0: STATS LAYER (mounted only when DEBUG is enabled)
                    if (this.SETTINGS.DEBUG === true) {
                        const STATS_LAYER = document.createElement("div");
                        STATS_LAYER.classList.add("NL_STATS_LAYER");
                        STATS_LAYER.style.position = "absolute";
                        STATS_LAYER.style.top = "8px";
                        STATS_LAYER.style.left = "8px";
                        STATS_LAYER.style.pointerEvents = "none";
                        STATS_LAYER.style.fontFamily = "var(--font-monospace)";
                        STATS_LAYER.style.fontSize = "12px";
                        // Preserve multi-line formatting for container, anchor, and frame time lines
                        STATS_LAYER.style.whiteSpace = "pre";
                        STATS_LAYER.style.color = "var(--text-normal)";
                        STATS_LAYER.style.zIndex = "12";
                        WRAPPER_ELEMENT.appendChild(STATS_LAYER);
                        MASTER_LAYERS.STATS_LAYER = STATS_LAYER;
                    }
                }
            } // RE-CREATE MASTER LAYER END

            // Validate required layers and compute shared viewport transform for both REFRESH and REDRAW
            if (
                !CANVAS_INSTANCE.VIEW.canvas.wrapperEl ||
                !CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_LAYER_RASTER ||
                !CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER ||
                !CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER ||
                !CANVAS_INSTANCE.MASTER_LAYERS.OBSTACLES_MASK ||
                !CANVAS_INSTANCE.MASTER_LAYERS.ANCHOR_CONTAINER_LAYER_RASTER ||
                !CANVAS_INSTANCE.MASTER_LAYERS.ANCHOR_LAYER_RASTER ||
                !CANVAS_INSTANCE.MASTER_LAYERS.WIRE_LAYER_RASTER
            )
            {
                continue;
            }

            const VIEW_WIDTH = Math.max(1, CANVAS_INSTANCE.VIEW.canvas.wrapperEl.clientWidth);
            const VIEW_HEIGHT = Math.max(1, CANVAS_INSTANCE.VIEW.canvas.wrapperEl.clientHeight);

            let CANVAS_SCALE = Math.pow(2, CANVAS_INSTANCE.VIEW.canvas.zoom || 0 );
            if ( CANVAS_INSTANCE.VIEW.canvas.scale !== undefined && CANVAS_INSTANCE.VIEW.canvas.scale !== null )
            {
                CANVAS_SCALE = CANVAS_INSTANCE.VIEW.canvas.scale;
            }

            const OFFSET_X = (VIEW_WIDTH / 2) - (CANVAS_INSTANCE.VIEW.canvas.x * CANVAS_SCALE);
            const OFFSET_Y = (VIEW_HEIGHT / 2) - (CANVAS_INSTANCE.VIEW.canvas.y * CANVAS_SCALE);

            // Track whether OBSTACLES_MASK and obstacle culling were already updated during REFRESH on this pass
            let OBSTACLES_MASK_UPDATED = false;

            // REFRESH THE GRAPHICAL ELEMENTS - rerender
            if (CANVAS_INSTANCE.RECALCULATE_GRAPH || CANVAS_INSTANCE.REFRESH) 
            {
                // THE ACTUAL RENDERING PART OF THE PROGRAMM

                // Synchronise canvas node border colour both ways with the configured frontmatter property (frontmatter wins on conflict)
                let COLOUR_PROPERTY_NAME = "";
                if (typeof this.SETTINGS.VISUAL.CANVAS_NODE_COLOUR_PROPERTY_NAME === "string")
                {
                    COLOUR_PROPERTY_NAME = this.SETTINGS.VISUAL.CANVAS_NODE_COLOUR_PROPERTY_NAME.trim();
                }

                if (COLOUR_PROPERTY_NAME !== "" && CANVAS_INSTANCE.NODE_COLOUR_SNAPSHOTS)
                {
                    let HAS_NODE_COLOUR_UPDATES = false;
                    const CURRENT_TIMESTAMP = Date.now();

                    for (let NODE_INDEX = 0; NODE_INDEX < CANVAS_INSTANCE.ALL_NODES.length; NODE_INDEX++)
                    {
                        const NODE_ENTRY = CANVAS_INSTANCE.ALL_NODES[NODE_INDEX];
                        const CANVAS_NODE = NODE_ENTRY.NODE;
                        if (!CANVAS_NODE || !CANVAS_NODE.file || CANVAS_NODE.file.extension !== "md")
                        {
                            continue;
                        }

                        const NODE_FILE = CANVAS_NODE.file;
                        const NODE_FRONTMATTER = this.app.metadataCache.getFileCache(NODE_FILE)?.frontmatter;
                        if (!NODE_FRONTMATTER || !Object.prototype.hasOwnProperty.call(NODE_FRONTMATTER, COLOUR_PROPERTY_NAME))
                        {
                            continue;
                        }

                        const RAW_FRONTMATTER_COLOUR = NODE_FRONTMATTER[COLOUR_PROPERTY_NAME];
                        let FRONTMATTER_COLOUR = "";
                        let HAS_VALID_FRONTMATTER_COLOUR = false;

                        if (RAW_FRONTMATTER_COLOUR === null || RAW_FRONTMATTER_COLOUR === "")
                        {
                            FRONTMATTER_COLOUR = "";
                            HAS_VALID_FRONTMATTER_COLOUR = true;
                        }
                        else if (
                            typeof RAW_FRONTMATTER_COLOUR === "number" &&
                            Number.isInteger(RAW_FRONTMATTER_COLOUR) &&
                            RAW_FRONTMATTER_COLOUR >= 1 &&
                            RAW_FRONTMATTER_COLOUR <= 6
                        )
                        {
                            FRONTMATTER_COLOUR = String(RAW_FRONTMATTER_COLOUR);
                            HAS_VALID_FRONTMATTER_COLOUR = true;
                        }
                        else if (typeof RAW_FRONTMATTER_COLOUR === "string")
                        {
                            const TRIMMED_COLOUR = RAW_FRONTMATTER_COLOUR.trim();
                            if (TRIMMED_COLOUR === "" || /^[1-6]$/.test(TRIMMED_COLOUR) || /^#[0-9A-Fa-f]{6}$/.test(TRIMMED_COLOUR))
                            {
                                FRONTMATTER_COLOUR = TRIMMED_COLOUR;
                                HAS_VALID_FRONTMATTER_COLOUR = true;
                            }
                        }

                        let LIVE_NODE_DATA = null;
                        if (typeof CANVAS_NODE.getData === "function")
                        {
                            LIVE_NODE_DATA = CANVAS_NODE.getData();
                        }
                        let LIVE_NODE_COLOUR = "";
                        if (LIVE_NODE_DATA && typeof LIVE_NODE_DATA.color === "string")
                        {
                            LIVE_NODE_COLOUR = LIVE_NODE_DATA.color.trim();
                        }

                        const COLOUR_SNAPSHOT = CANVAS_INSTANCE.NODE_COLOUR_SNAPSHOTS.get(CANVAS_NODE.id);

                        // Wait for metadataCache to finish indexing our own frontmatter write before comparing again
                        if (COLOUR_SNAPSHOT && COLOUR_SNAPSHOT.PENDING_COLOUR !== null)
                        {
                            if (FRONTMATTER_COLOUR.toLowerCase() === COLOUR_SNAPSHOT.PENDING_COLOUR.toLowerCase())
                            {
                                COLOUR_SNAPSHOT.PENDING_COLOUR = null;
                                COLOUR_SNAPSHOT.FRONTMATTER_COLOUR = FRONTMATTER_COLOUR;
                            }
                            else if ((CURRENT_TIMESTAMP - COLOUR_SNAPSHOT.PENDING_TIMESTAMP) < 2000)
                            {
                                continue;
                            }
                            else
                            {
                                COLOUR_SNAPSHOT.PENDING_COLOUR = null;
                            }
                        }

                        if (!COLOUR_SNAPSHOT)
                        {
                            if (HAS_VALID_FRONTMATTER_COLOUR && FRONTMATTER_COLOUR.toLowerCase() !== LIVE_NODE_COLOUR.toLowerCase())
                            {
                                if (LIVE_NODE_DATA && typeof CANVAS_NODE.setData === "function")
                                {
                                    const UPDATED_NODE_DATA = { ...LIVE_NODE_DATA };
                                    if (FRONTMATTER_COLOUR === "")
                                    {
                                        delete UPDATED_NODE_DATA.color;
                                    }
                                    else
                                    {
                                        UPDATED_NODE_DATA.color = FRONTMATTER_COLOUR;
                                    }
                                    CANVAS_NODE.setData(UPDATED_NODE_DATA);
                                    HAS_NODE_COLOUR_UPDATES = true;
                                }

                                CANVAS_INSTANCE.NODE_COLOUR_SNAPSHOTS.set(CANVAS_NODE.id, {
                                    CANVAS_COLOUR: FRONTMATTER_COLOUR,
                                    FRONTMATTER_COLOUR: FRONTMATTER_COLOUR,
                                    PENDING_COLOUR: null,
                                    PENDING_TIMESTAMP: 0
                                });
                            }
                            else
                            {
                                CANVAS_INSTANCE.NODE_COLOUR_SNAPSHOTS.set(CANVAS_NODE.id, {
                                    CANVAS_COLOUR: LIVE_NODE_COLOUR,
                                    FRONTMATTER_COLOUR: FRONTMATTER_COLOUR,
                                    PENDING_COLOUR: null,
                                    PENDING_TIMESTAMP: 0
                                });
                            }
                            continue;
                        }

                        const FRONTMATTER_CHANGED =
                            HAS_VALID_FRONTMATTER_COLOUR &&
                            (FRONTMATTER_COLOUR.toLowerCase() !== COLOUR_SNAPSHOT.FRONTMATTER_COLOUR.toLowerCase());
                        const CANVAS_CHANGED =
                            (LIVE_NODE_COLOUR.toLowerCase() !== COLOUR_SNAPSHOT.CANVAS_COLOUR.toLowerCase());

                        if (FRONTMATTER_CHANGED)
                        {
                            // Frontmatter takes priority on any edit or conflict
                            if (
                                FRONTMATTER_COLOUR.toLowerCase() !== LIVE_NODE_COLOUR.toLowerCase() &&
                                LIVE_NODE_DATA &&
                                typeof CANVAS_NODE.setData === "function"
                            )
                            {
                                const UPDATED_NODE_DATA = { ...LIVE_NODE_DATA };
                                if (FRONTMATTER_COLOUR === "")
                                {
                                    delete UPDATED_NODE_DATA.color;
                                }
                                else
                                {
                                    UPDATED_NODE_DATA.color = FRONTMATTER_COLOUR;
                                }
                                CANVAS_NODE.setData(UPDATED_NODE_DATA);
                                HAS_NODE_COLOUR_UPDATES = true;
                            }

                            COLOUR_SNAPSHOT.CANVAS_COLOUR = FRONTMATTER_COLOUR;
                            COLOUR_SNAPSHOT.FRONTMATTER_COLOUR = FRONTMATTER_COLOUR;
                        }
                        else if (CANVAS_CHANGED)
                        {
                            // Write node border colour change back to frontmatter so autosave does not revert it
                            COLOUR_SNAPSHOT.CANVAS_COLOUR = LIVE_NODE_COLOUR;
                            COLOUR_SNAPSHOT.PENDING_COLOUR = LIVE_NODE_COLOUR;
                            COLOUR_SNAPSHOT.PENDING_TIMESTAMP = CURRENT_TIMESTAMP;

                            this.app.fileManager.processFrontMatter(NODE_FILE, (FRONTMATTER) =>
                            {
                                FRONTMATTER[COLOUR_PROPERTY_NAME] = LIVE_NODE_COLOUR;
                            });
                        }
                    }

                    if (HAS_NODE_COLOUR_UPDATES && typeof CANVAS_INSTANCE.VIEW.canvas.requestSave === "function")
                    {
                        CANVAS_INSTANCE.VIEW.canvas.requestSave();
                    }
                }

                // Refresh live world position, size, culling state, and reset anchor lists once per active node
                for ( let ACTIVE_INDEX = 0; ACTIVE_INDEX < CANVAS_INSTANCE.ACTIVE_NODES.length; ACTIVE_INDEX++ )
                {
                    const ACTIVE_NODE = CANVAS_INSTANCE.ACTIVE_NODES[ACTIVE_INDEX];
                    const NODE_ENTRY = CANVAS_INSTANCE.ALL_NODES[ACTIVE_NODE.NODE_ID];

                    if ( NODE_ENTRY && NODE_ENTRY.NODE )
                    {
                        ACTIVE_NODE.WORLD_POSITION.X = NODE_ENTRY.NODE.x + ( NODE_ENTRY.NODE.width / 2 );
                        ACTIVE_NODE.WORLD_POSITION.Y = NODE_ENTRY.NODE.y + ( NODE_ENTRY.NODE.height / 2 );
                        ACTIVE_NODE.WORLD_SIZE.WIDTH = NODE_ENTRY.NODE.width;
                        ACTIVE_NODE.WORLD_SIZE.HEIGHT = NODE_ENTRY.NODE.height;

                        let IS_CULLED = false;
                        if
                        (
                            VIEWPORT_BOUNDING_BOX &&
                            (
                                (NODE_ENTRY.NODE.x + NODE_ENTRY.NODE.width) < VIEWPORT_BOUNDING_BOX.minX ||
                                NODE_ENTRY.NODE.x > VIEWPORT_BOUNDING_BOX.maxX ||
                                (NODE_ENTRY.NODE.y + NODE_ENTRY.NODE.height) < VIEWPORT_BOUNDING_BOX.minY ||
                                NODE_ENTRY.NODE.y > VIEWPORT_BOUNDING_BOX.maxY
                            )
                        )
                        {
                            IS_CULLED = true;
                        }
                        ACTIVE_NODE.CULLED = IS_CULLED;
                        NODE_ENTRY.CULLED = IS_CULLED;
                    }

                    for ( const NODE_PROPERTY of ACTIVE_NODE.PROPERTIES )
                    {
                        NODE_PROPERTY.ANCHORS = [];
                    }
                }

                // Scan nodes pairwise
                // Use index-offset loops so each pair of positions is only visited once
                for ( let SOURCE_INDEX = 0; SOURCE_INDEX < CANVAS_INSTANCE.ACTIVE_NODES.length; SOURCE_INDEX++ )
                {
                    const SOURCE_NODE = CANVAS_INSTANCE.ACTIVE_NODES[SOURCE_INDEX];

                    // Start partner index after source index to avoid scanning the reverse pair
                    for ( let PARTNER_INDEX = SOURCE_INDEX + 1; PARTNER_INDEX < CANVAS_INSTANCE.ACTIVE_NODES.length; PARTNER_INDEX++ )
                    {
                        const PARTNER_NODE = CANVAS_INSTANCE.ACTIVE_NODES[PARTNER_INDEX];

                        if (SOURCE_NODE.NODE_ID !== PARTNER_NODE.NODE_ID ) 
                        {

                            // UPDATE node world position and size


                            // find relative positions with a partner node to udate DIRECTION
                            // compare world positions right here and calculate which edge points to the partner node
                            // find relative positions with a partner node to udate DIRECTION
                            // Compare horizontal and vertical world-space offsets to assign 0 - left, 1 - top, 2 - right, 3 - bottom
                            const DELTA_X = PARTNER_NODE.WORLD_POSITION.X - SOURCE_NODE.WORLD_POSITION.X;
                            const DELTA_Y = PARTNER_NODE.WORLD_POSITION.Y - SOURCE_NODE.WORLD_POSITION.Y;
                            let TO_PARTNER_DIR = 0;
                            let TO_SOURCE_DIR = 0;

                            if (Math.abs(DELTA_X) >= Math.abs(DELTA_Y))
                            {
                                if (DELTA_X >= 0)
                                {
                                    TO_PARTNER_DIR = 2;
                                    TO_SOURCE_DIR = 0;
                                }
                                else
                                {
                                    TO_PARTNER_DIR = 0;
                                    TO_SOURCE_DIR = 2;
                                }
                            }
                            else
                            {
                                if (DELTA_Y >= 0)
                                {
                                    TO_PARTNER_DIR = 3;
                                    TO_SOURCE_DIR = 1;
                                }
                                else
                                {
                                    TO_PARTNER_DIR = 1;
                                    TO_SOURCE_DIR = 3;
                                }
                            }

                            for ( const SOURCE_PROPERTY of SOURCE_NODE.PROPERTIES )
                            {
                                for (const PARTNER_PROPERTY of PARTNER_NODE.PROPERTIES )
                                {
                                    // Check independently whether source or partner already has an anchor on its target edge
                                    let SOURCE_HAS_ANCHOR = false;
                                    for ( const SOURCE_ANCHOR of SOURCE_PROPERTY.ANCHORS )
                                    {
                                        if ( SOURCE_ANCHOR.DIRECTION === TO_PARTNER_DIR )
                                        {
                                            SOURCE_HAS_ANCHOR = true;
                                            break;
                                        }
                                    }

                                    let PARTNER_HAS_ANCHOR = false;
                                    for ( const PARTNER_ANCHOR of PARTNER_PROPERTY.ANCHORS )
                                    {
                                        if ( PARTNER_ANCHOR.DIRECTION === TO_SOURCE_DIR )
                                        {
                                            PARTNER_HAS_ANCHOR = true;
                                            break;
                                        }
                                    }

                                    // Skip FROM/TO checks only when both properties already have anchors on these edges
                                    if (SOURCE_HAS_ANCHOR && PARTNER_HAS_ANCHOR)
                                    {
                                        continue;
                                    }

                                    // check FROM/TO
                                    // Match frontmatter sync rules: same property name when both TO/FROM are empty, or either property lists the other in FROM/TO
                                    let ANCHORS_ACTIVE = false;
                                    if 
                                    (
                                        (
                                            this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].NAME === this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].NAME &&
                                            !(
                                                this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].TO?.length ||
                                                this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].FROM?.length ||
                                                this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].TO?.length ||
                                                this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].FROM?.length
                                            )
                                        ) ||
                                        (Array.isArray(this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].FROM) && this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].FROM.includes(this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].NAME)) ||
                                        (Array.isArray(this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].TO) && this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].TO.includes(this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].NAME)) ||
                                        (Array.isArray(this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].FROM) && this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].FROM.includes(this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].NAME)) ||
                                        (Array.isArray(this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].TO) && this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].TO.includes(this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].NAME))
                                    )
                                    {
                                        ANCHORS_ACTIVE = true;
                                    }

                                    if 
                                    (   
                                        SOURCE_PROPERTY.PROPERTY_ACTIVE && PARTNER_PROPERTY.PROPERTY_ACTIVE && ANCHORS_ACTIVE
                                    )
                                    {
                                        // Add only the missing anchor(s) for each side
                                        if (!SOURCE_HAS_ANCHOR)
                                        {
                                            SOURCE_PROPERTY.ANCHORS.push
                                            (
                                                {
                                                    ANCHOR_ID: SOURCE_PROPERTY.ANCHORS.length,
                                                    ANCHOR_ACTIVE: true,
                                                    DIRECTION: TO_PARTNER_DIR,
                                                    SIDE: this.SETTINGS.USER_PROPERTIES[SOURCE_PROPERTY.PROPERTY_ID].VISUAL.CONTAINER_SIDE
                                                }
                                            );
                                        }

                                        if (!PARTNER_HAS_ANCHOR)
                                        {
                                            PARTNER_PROPERTY.ANCHORS.push
                                            (
                                                {
                                                    ANCHOR_ID: PARTNER_PROPERTY.ANCHORS.length,
                                                    ANCHOR_ACTIVE: true,
                                                    DIRECTION: TO_SOURCE_DIR,
                                                    SIDE: this.SETTINGS.USER_PROPERTIES[PARTNER_PROPERTY.PROPERTY_ID].VISUAL.CONTAINER_SIDE
                                                }
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // ANCHORS AND ANCHOR CONTAINERS

                // Reset container and anchor lookup tables before rebuilding
                CANVAS_INSTANCE.CONTAINERS = [];
                CANVAS_INSTANCE.ANCHORS = [];

                const PADDING_MATCHES = (this.SETTINGS.VISUAL.CONTAINER_PADDING || "10px 10px 10px 10px").match(/\d+/g);
                let PADDING_VALUES = [10];
                if (PADDING_MATCHES && PADDING_MATCHES.length > 0)
                {
                    PADDING_VALUES = PADDING_MATCHES.map(Number);
                }
                let PADDING_TOP = 10;
                if (PADDING_VALUES[0] !== undefined)
                {
                    PADDING_TOP = PADDING_VALUES[0];
                }
                let PADDING_RIGHT = PADDING_TOP;
                if (PADDING_VALUES[1] !== undefined)
                {
                    PADDING_RIGHT = PADDING_VALUES[1];
                }
                let PADDING_BOTTOM = PADDING_TOP;
                if (PADDING_VALUES[2] !== undefined)
                {
                    PADDING_BOTTOM = PADDING_VALUES[2];
                }
                let PADDING_LEFT = PADDING_RIGHT;
                if (PADDING_VALUES[3] !== undefined)
                {
                    PADDING_LEFT = PADDING_VALUES[3];
                }

                for ( let ACTIVE_NODE_INDEX = 0; ACTIVE_NODE_INDEX < CANVAS_INSTANCE.ACTIVE_NODES.length; ACTIVE_NODE_INDEX++ )
                {
                    const ACTIVE_NODE = CANVAS_INSTANCE.ACTIVE_NODES[ACTIVE_NODE_INDEX];
                    const NODE_ANCHOR_CONTAINERS = [];

                    // calculate anchor positions for EVERY active node even if culled since we need them to draw wires that go outside of the screen view
                    for ( let PROPERTY_INDEX = 0; PROPERTY_INDEX < ACTIVE_NODE.PROPERTIES.length; PROPERTY_INDEX++ )
                    {
                        const PROPERTY = ACTIVE_NODE.PROPERTIES[PROPERTY_INDEX];
                        if ( !PROPERTY.PROPERTY_ACTIVE )
                        {
                            continue;
                        }

                        // Read size and colour from USER_PROPERTIES using integer PROPERTY_ID
                        const ANCHOR_SIZE = this.SETTINGS.USER_PROPERTIES[PROPERTY.PROPERTY_ID].VISUAL.ANCHOR_SIZE;
                        const ANCHOR_COLOUR = this.SETTINGS.USER_PROPERTIES[PROPERTY.PROPERTY_ID].COLOUR;

                        for ( let ANCHOR_INDEX = 0; ANCHOR_INDEX < PROPERTY.ANCHORS.length; ANCHOR_INDEX++ )
                        {
                            const ANCHOR = PROPERTY.ANCHORS[ANCHOR_INDEX];

                            if ( !ANCHOR.ANCHOR_ACTIVE )
                            {
                                continue;
                            }

                            // reuse or create a new containe per direction and side slot
                            let CONTAINER = null;
                            for ( const EXISTING_CONTAINER of NODE_ANCHOR_CONTAINERS )
                            {
                                if ( EXISTING_CONTAINER.DIRECTION === ANCHOR.DIRECTION && EXISTING_CONTAINER.SIDE === ANCHOR.SIDE )
                                {
                                    CONTAINER = EXISTING_CONTAINER;
                                    break;
                                }
                            }
                            if ( CONTAINER === null )
                            {
                                CONTAINER =
                                {
                                    DIRECTION: ANCHOR.DIRECTION,
                                    SIDE: ANCHOR.SIDE,
                                    ROW_INDEX: 0,
                                    ROWS: [ { ANCHORS: [], SIZE: { x: 0, y: 0 }, MAXIMUM_ANCHOR_SIZE: 0 } ], // size as CONTAINER.SIZE same logic
                                    SIZE: { x: 0, y: 0 }, // width and height not worldspace but x is width along edge and y is across node edgee
                                    POSITION: { x: 0, y: 0 } // worldspace position
                                };
                                NODE_ANCHOR_CONTAINERS.push( CONTAINER );
                            }
                            // these checks above should save us from duplicate anchors on the same sides

                            // Calculate Anchor containers and anchors dimentions
                            const IS_HORIZONTAL = ( ANCHOR.DIRECTION === 1 || ANCHOR.DIRECTION === 3 );
                            let NODE_EDGE_LENGTH = ACTIVE_NODE.WORLD_SIZE.HEIGHT;
                            let CONTAINER_PADDING_X = PADDING_TOP + PADDING_BOTTOM;
                            if (IS_HORIZONTAL)
                            {
                                NODE_EDGE_LENGTH = ACTIVE_NODE.WORLD_SIZE.WIDTH;
                                CONTAINER_PADDING_X = PADDING_LEFT + PADDING_RIGHT;
                            }

                            // arrange anchors in a grid along the avaliable edge half length
                            // calculate required width and height from anchor sizes - these do not include padding from container borders to anchors.

                            // check if we can add one more anchor
                            const AVALIABLE_EDGE_LENGTH = (NODE_EDGE_LENGTH / 2) - 8 - CONTAINER_PADDING_X; // 8 pixel margin to not go over the edges

                            // Calculate required width and height from anchor sizes - these do not include padding from container borders to anchors
                            let CURRENT_ROW = CONTAINER.ROWS[CONTAINER.ROW_INDEX];
                            let ANCHOR_GAP = { x: 0, y: 0 }; // a vector
                            if ( CURRENT_ROW.ANCHORS.length > 0 )
                            {
                                const PREVIOUS_ROW_ANCHOR = CURRENT_ROW.ANCHORS[CURRENT_ROW.ANCHORS.length - 1];
                                ANCHOR_GAP.x = Math.max( PREVIOUS_ROW_ANCHOR.ANCHOR_SIZE, ANCHOR_SIZE ) * this.SETTINGS.VISUAL.ANCHOR_SEPARATION.x;
                            }

                            // wrap around to a new row once the row is full
                            const ROW_WIDTH_WITH_NEW_ANCHOR = CURRENT_ROW.SIZE.x + ANCHOR_GAP.x + ANCHOR_SIZE;
                            if ( CURRENT_ROW.ANCHORS.length > 0 && ROW_WIDTH_WITH_NEW_ANCHOR > AVALIABLE_EDGE_LENGTH )
                            {
                                CONTAINER.ROW_INDEX += 1;
                                CONTAINER.ROWS.push( { ANCHORS: [], SIZE: { x: 0, y: 0 }, MAXIMUM_ANCHOR_SIZE: 0 } );
                                ANCHOR_INDEX -= 1; // stay on this anchor but move to next row
                                continue;
                            }

                            // Accumulate CONTAINER.SIZE.y incrementally as rows are populated so no separate Y-sizing loop is needed
                            if ( CONTAINER.ROW_INDEX === 0 )
                            {
                                if ( ANCHOR_SIZE > CURRENT_ROW.MAXIMUM_ANCHOR_SIZE )
                                {
                                    CONTAINER.SIZE.y += ANCHOR_SIZE - CURRENT_ROW.MAXIMUM_ANCHOR_SIZE;
                                }
                            }
                            else
                            {
                                const PREVIOUS_ROW = CONTAINER.ROWS[CONTAINER.ROW_INDEX - 1];
                                if ( CURRENT_ROW.ANCHORS.length === 0 )
                                {
                                    CONTAINER.SIZE.y += ( Math.max( PREVIOUS_ROW.MAXIMUM_ANCHOR_SIZE, ANCHOR_SIZE ) * this.SETTINGS.VISUAL.ANCHOR_SEPARATION.y ) + ANCHOR_SIZE;
                                }
                                else if ( ANCHOR_SIZE > CURRENT_ROW.MAXIMUM_ANCHOR_SIZE )
                                {
                                    const PREVIOUS_ROW_GAP = Math.max( PREVIOUS_ROW.MAXIMUM_ANCHOR_SIZE, CURRENT_ROW.MAXIMUM_ANCHOR_SIZE ) * this.SETTINGS.VISUAL.ANCHOR_SEPARATION.y;
                                    const UPDATED_ROW_GAP = Math.max( PREVIOUS_ROW.MAXIMUM_ANCHOR_SIZE, ANCHOR_SIZE ) * this.SETTINGS.VISUAL.ANCHOR_SEPARATION.y;
                                    CONTAINER.SIZE.y += ( UPDATED_ROW_GAP - PREVIOUS_ROW_GAP ) + ( ANCHOR_SIZE - CURRENT_ROW.MAXIMUM_ANCHOR_SIZE );
                                }
                            }

                            const ANCHOR_POSITION =
                            {
                                x: CURRENT_ROW.SIZE.x + ANCHOR_GAP.x,
                                y: 0
                            };

                            CURRENT_ROW.SIZE.x = ANCHOR_POSITION.x + ANCHOR_SIZE;

                            if ( ANCHOR_SIZE > CURRENT_ROW.MAXIMUM_ANCHOR_SIZE )
                            {
                                CURRENT_ROW.MAXIMUM_ANCHOR_SIZE = ANCHOR_SIZE;
                                CURRENT_ROW.SIZE.y = ANCHOR_SIZE;
                            }

                            CURRENT_ROW.ANCHORS.push
                            (
                                {
                                    ANCHOR: ANCHOR,
                                    PROPERTY_INDEX: PROPERTY_INDEX,
                                    ANCHOR_SIZE: ANCHOR_SIZE,
                                    COLOUR: ANCHOR_COLOUR,
                                    ANCHOR_POSITION: ANCHOR_POSITION
                                }
                            );

                            // Track widest row across this container
                            if ( CURRENT_ROW.SIZE.x > CONTAINER.SIZE.x )
                            {
                                CONTAINER.SIZE.x = CURRENT_ROW.SIZE.x;
                            }
                        }
                    }

                    // Loop 2: compute container world POSITION and centered ANCHOR.POSITION (Row 0 closest to node edge, growing outward)
                    for ( const CONTAINER of NODE_ANCHOR_CONTAINERS )
                    {

                        const IS_HORIZONTAL = ( CONTAINER.DIRECTION === 1 || CONTAINER.DIRECTION === 3 );
                        let NODE_EDGE_LENGTH = ACTIVE_NODE.WORLD_SIZE.HEIGHT;
                        let CONTAINER_PADDING = {
                                                    x: PADDING_TOP + PADDING_BOTTOM, 
                                                    y: PADDING_LEFT + PADDING_RIGHT
                                                };
                        if ( IS_HORIZONTAL )
                        {
                            NODE_EDGE_LENGTH = ACTIVE_NODE.WORLD_SIZE.WIDTH;
                            CONTAINER_PADDING = {
                                                    x: PADDING_LEFT + PADDING_RIGHT,
                                                    y: PADDING_TOP + PADDING_BOTTOM
                                                };
                        }

                        const NODE_OVERLAP_PADDING = 0;
                        const PADDED_CONTAINER_SIZE =   {
                                                            x: CONTAINER.SIZE.x + CONTAINER_PADDING.x,
                                                            y: CONTAINER.SIZE.y + CONTAINER_PADDING.y
                                                        };

                        

                        const AVALIABLE_NODE_EDGE_LENGTH = Math.max( 0, ( NODE_EDGE_LENGTH / 2 ) - PADDED_CONTAINER_SIZE.x - 8 );

                        let POSITION_ALONG_EDGE = 0;
                        if ( !CONTAINER.SIDE )
                        {
                            POSITION_ALONG_EDGE = 8 + ( AVALIABLE_NODE_EDGE_LENGTH * this.SETTINGS.VISUAL.CONTAINER_OFFSET );
                        }
                        else
                        {
                            POSITION_ALONG_EDGE = NODE_EDGE_LENGTH - 8 - PADDED_CONTAINER_SIZE.x - ( AVALIABLE_NODE_EDGE_LENGTH * this.SETTINGS.VISUAL.CONTAINER_OFFSET );
                        }

                        const NODE_LEFT = ACTIVE_NODE.WORLD_POSITION.X - ( ACTIVE_NODE.WORLD_SIZE.WIDTH / 2 );
                        const NODE_TOP = ACTIVE_NODE.WORLD_POSITION.Y - ( ACTIVE_NODE.WORLD_SIZE.HEIGHT / 2 );
                        let CONTAINER_LEFT = NODE_LEFT;
                        let CONTAINER_TOP = NODE_TOP;
                        let CONTAINER_WIDTH = 0;
                        let CONTAINER_HEIGHT = 0;

                        if ( CONTAINER.DIRECTION === 0 )
                        {
                            CONTAINER_WIDTH = PADDED_CONTAINER_SIZE.y + NODE_OVERLAP_PADDING;
                            CONTAINER_HEIGHT = PADDED_CONTAINER_SIZE.x;
                            CONTAINER_LEFT = NODE_LEFT - PADDED_CONTAINER_SIZE.y;
                            CONTAINER_TOP = NODE_TOP + POSITION_ALONG_EDGE;
                        }
                        else if ( CONTAINER.DIRECTION === 1 )
                        {
                            CONTAINER_WIDTH = PADDED_CONTAINER_SIZE.x;
                            CONTAINER_HEIGHT = PADDED_CONTAINER_SIZE.y + NODE_OVERLAP_PADDING;
                            CONTAINER_LEFT = NODE_LEFT + POSITION_ALONG_EDGE;
                            CONTAINER_TOP = NODE_TOP - PADDED_CONTAINER_SIZE.y;
                        }
                        else if ( CONTAINER.DIRECTION === 2 )
                        {
                            CONTAINER_WIDTH = PADDED_CONTAINER_SIZE.y + NODE_OVERLAP_PADDING;
                            CONTAINER_HEIGHT = PADDED_CONTAINER_SIZE.x;
                            CONTAINER_LEFT = NODE_LEFT + ACTIVE_NODE.WORLD_SIZE.WIDTH - NODE_OVERLAP_PADDING;
                            CONTAINER_TOP = NODE_TOP + POSITION_ALONG_EDGE;
                        }
                        else if ( CONTAINER.DIRECTION === 3 )
                        {
                            CONTAINER_WIDTH = PADDED_CONTAINER_SIZE.x;
                            CONTAINER_HEIGHT = PADDED_CONTAINER_SIZE.y + NODE_OVERLAP_PADDING;
                            CONTAINER_LEFT = NODE_LEFT + POSITION_ALONG_EDGE;
                            CONTAINER_TOP = NODE_TOP + ACTIVE_NODE.WORLD_SIZE.HEIGHT - NODE_OVERLAP_PADDING;
                        }

                        CONTAINER.POSITION.x = CONTAINER_LEFT;
                        CONTAINER.POSITION.y = CONTAINER_TOP;

                        // Cache container world geometry so REDRAW can render containers on pan/zoom without re-running REFRESH
                        const CONTAINER_RADIUS = Math.min(4, CONTAINER_WIDTH / 2, CONTAINER_HEIGHT / 2);
                        let CORNER_RADII = [CONTAINER_RADIUS, CONTAINER_RADIUS, CONTAINER_RADIUS, CONTAINER_RADIUS];
                        if (CONTAINER.DIRECTION === 0)
                        {
                            CORNER_RADII = [CONTAINER_RADIUS, 0, 0, CONTAINER_RADIUS];
                        }
                        else if (CONTAINER.DIRECTION === 1)
                        {
                            CORNER_RADII = [CONTAINER_RADIUS, CONTAINER_RADIUS, 0, 0];
                        }
                        else if (CONTAINER.DIRECTION === 2)
                        {
                            CORNER_RADII = [0, CONTAINER_RADIUS, CONTAINER_RADIUS, 0];
                        }
                        else if (CONTAINER.DIRECTION === 3)
                        {
                            CORNER_RADII = [0, 0, CONTAINER_RADIUS, CONTAINER_RADIUS];
                        }

                        CANVAS_INSTANCE.CONTAINERS.push({
                            ACTIVE_NODE_ID: ACTIVE_NODE_INDEX,
                            DIRECTION: CONTAINER.DIRECTION,
                            LEFT: CONTAINER_LEFT,
                            TOP: CONTAINER_TOP,
                            WIDTH: CONTAINER_WIDTH,
                            HEIGHT: CONTAINER_HEIGHT,
                            RADIUS: CONTAINER_RADIUS,
                            CORNER_RADII: CORNER_RADII
                        });

                        let ROW_Y_OFFSET = 0;
                        for ( let ROW_INDEX = 0; ROW_INDEX < CONTAINER.ROWS.length; ROW_INDEX++ )
                        {
                            const ROW_ENTRY = CONTAINER.ROWS[ROW_INDEX];
                            if ( ROW_INDEX > 0 )
                            {
                                const PREVIOUS_ROW = CONTAINER.ROWS[ROW_INDEX - 1];
                                ROW_Y_OFFSET += Math.max( PREVIOUS_ROW.MAXIMUM_ANCHOR_SIZE, ROW_ENTRY.MAXIMUM_ANCHOR_SIZE ) * this.SETTINGS.VISUAL.ANCHOR_SEPARATION.y;
                            }

                            const ROW_CENTER_DISTANCE = ROW_Y_OFFSET + ( ROW_ENTRY.MAXIMUM_ANCHOR_SIZE / 2 );
                            const ROW_CENTER_OFFSET_X = ( CONTAINER.SIZE.x - ROW_ENTRY.SIZE.x ) / 2;

                            for ( const ROW_ANCHOR of ROW_ENTRY.ANCHORS )
                            {
                                const LOCAL_ANCHOR_CENTER_X = ROW_CENTER_OFFSET_X + ROW_ANCHOR.ANCHOR_POSITION.x + ( ROW_ANCHOR.ANCHOR_SIZE / 2 );
                                let WORLD_ANCHOR_X = 0;
                                let WORLD_ANCHOR_Y = 0;

                                // Offset anchors inside container padding (keeping row 0 aligned relative to the node edge)
                                if ( CONTAINER.DIRECTION === 0 )
                                {
                                    WORLD_ANCHOR_X = NODE_LEFT - PADDING_RIGHT - ROW_CENTER_DISTANCE;
                                    WORLD_ANCHOR_Y = CONTAINER.POSITION.y + PADDING_TOP + LOCAL_ANCHOR_CENTER_X;
                                }
                                else if ( CONTAINER.DIRECTION === 1 )
                                {
                                    WORLD_ANCHOR_X = CONTAINER.POSITION.x + PADDING_LEFT + LOCAL_ANCHOR_CENTER_X;
                                    WORLD_ANCHOR_Y = NODE_TOP - PADDING_BOTTOM - ROW_CENTER_DISTANCE;
                                }
                                else if ( CONTAINER.DIRECTION === 2 )
                                {
                                    WORLD_ANCHOR_X = NODE_LEFT + ACTIVE_NODE.WORLD_SIZE.WIDTH + PADDING_LEFT + ROW_CENTER_DISTANCE;
                                    WORLD_ANCHOR_Y = CONTAINER.POSITION.y + PADDING_TOP + LOCAL_ANCHOR_CENTER_X;
                                }
                                else if ( CONTAINER.DIRECTION === 3 )
                                {
                                    WORLD_ANCHOR_X = CONTAINER.POSITION.x + PADDING_LEFT + LOCAL_ANCHOR_CENTER_X;
                                    WORLD_ANCHOR_Y = NODE_TOP + ACTIVE_NODE.WORLD_SIZE.HEIGHT + PADDING_TOP + ROW_CENTER_DISTANCE;
                                }

                                ROW_ANCHOR.ANCHOR.POSITION =
                                {
                                    x: WORLD_ANCHOR_X,
                                    y: WORLD_ANCHOR_Y
                                };

                                // Store anchor metadata and render coordinates for REDRAW and hit-testing
                                CANVAS_INSTANCE.ANCHORS.push
                                (
                                    {
                                        NODE_ID: ACTIVE_NODE_INDEX,
                                        PROPERTY_ID: ACTIVE_NODE.PROPERTIES[ROW_ANCHOR.PROPERTY_INDEX].PROPERTY_ID,
                                        NODE_PROPERTIES_ID: ROW_ANCHOR.PROPERTY_INDEX,
                                        ANCHOR_ID: ROW_ANCHOR.ANCHOR.ANCHOR_ID,
                                        CULLED: ACTIVE_NODE.CULLED,
                                        WORLD_X: WORLD_ANCHOR_X,
                                        WORLD_Y: WORLD_ANCHOR_Y,
                                        ANCHOR_SIZE: ROW_ANCHOR.ANCHOR_SIZE,
                                        COLOUR: ROW_ANCHOR.COLOUR
                                    }
                                );
                            }

                            ROW_Y_OFFSET += ROW_ENTRY.MAXIMUM_ANCHOR_SIZE;
                        }
                    }
                }

                // WIRES REFRESH LOOP
                CANVAS_INSTANCE.WIRES = [];
                
                // a WIRE should have 
                // = 
                //  {   SOURCE_ANCHOR_ID, 
                //      PARTNER_ANCHOR_ID,  
                //      DIRECTION = 0 - no direction, 1 - to partner, 2 - to partner, 3 - bith ways 2 arrows 
                //  } // all other information can be recieved from the anchors in CANVAS_INSTANCE.ANCHORS including what property the anchor, the world pos, and from property id on the anchor - recieve user settings. 

                const UPDATED_WIRES = []; // check that no duplicate wires exist.
                // Pairwise loop across CANVAS_INSTANCE.ANCHORS so every unordered anchor pair is evaluated once
                for (let SOURCE_ANCHOR_INDEX = 0; SOURCE_ANCHOR_INDEX < CANVAS_INSTANCE.ANCHORS.length; SOURCE_ANCHOR_INDEX++ )
                {
                    const SOURCE_ANCHOR_METADATA = CANVAS_INSTANCE.ANCHORS[SOURCE_ANCHOR_INDEX];
                    const SOURCE_ACTIVE_NODE = CANVAS_INSTANCE.ACTIVE_NODES[SOURCE_ANCHOR_METADATA.NODE_ID];
                    const SOURCE_NODE_ENTRY = CANVAS_INSTANCE.ALL_NODES[SOURCE_ACTIVE_NODE.NODE_ID];
                    const SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[SOURCE_ANCHOR_METADATA.PROPERTY_ID];

                    if (!SOURCE_NODE_ENTRY || !SOURCE_NODE_ENTRY.NODE || !SOURCE_NODE_ENTRY.NODE.file || SOURCE_NODE_ENTRY.NODE.file.extension !== "md")
                    {
                        continue;
                    }

                    const SOURCE_FILE = SOURCE_NODE_ENTRY.NODE.file;
                    const SOURCE_FRONTMATTER = this.app.metadataCache.getFileCache(SOURCE_FILE)?.frontmatter;
                    if (!SOURCE_FRONTMATTER)
                    {
                        continue;
                    }

                    for (let PARTNER_ANCHOR_INDEX = SOURCE_ANCHOR_INDEX + 1; PARTNER_ANCHOR_INDEX < CANVAS_INSTANCE.ANCHORS.length; PARTNER_ANCHOR_INDEX++ )
                    {
                        const PARTNER_ANCHOR_METADATA = CANVAS_INSTANCE.ANCHORS[PARTNER_ANCHOR_INDEX];

                        // don't connect anchors on the same node
                        if (SOURCE_ANCHOR_METADATA.NODE_ID === PARTNER_ANCHOR_METADATA.NODE_ID)
                        {
                            continue;
                        }

                        const PARTNER_ACTIVE_NODE = CANVAS_INSTANCE.ACTIVE_NODES[PARTNER_ANCHOR_METADATA.NODE_ID];
                        const PARTNER_NODE_ENTRY = CANVAS_INSTANCE.ALL_NODES[PARTNER_ACTIVE_NODE.NODE_ID];
                        const PARTNER_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[PARTNER_ANCHOR_METADATA.PROPERTY_ID];

                        if (!PARTNER_NODE_ENTRY || !PARTNER_NODE_ENTRY.NODE || !PARTNER_NODE_ENTRY.NODE.file || PARTNER_NODE_ENTRY.NODE.file.extension !== "md")
                        {
                            continue;
                        }

                        const PARTNER_FILE = PARTNER_NODE_ENTRY.NODE.file;
                        const PARTNER_FRONTMATTER = this.app.metadataCache.getFileCache(PARTNER_FILE)?.frontmatter;
                        if (!PARTNER_FRONTMATTER)
                        {
                            continue;
                        }

                        // 1. Access user settings property and check if source and partner anchors can connect by FROM/TO rules, and set arrow direction strictly from FROM/TO
                        const BOTH_NAME_MATCH = (SOURCE_USER_PROPERTY.NAME === PARTNER_USER_PROPERTY.NAME) &&
                        !(
                            SOURCE_USER_PROPERTY.TO?.length ||
                            SOURCE_USER_PROPERTY.FROM?.length ||
                            PARTNER_USER_PROPERTY.TO?.length ||
                            PARTNER_USER_PROPERTY.FROM?.length
                        );

                        // TO / FROM CHECKS
                        const TO_PARTNER =
                            (Array.isArray(SOURCE_USER_PROPERTY.TO) && SOURCE_USER_PROPERTY.TO.includes(PARTNER_USER_PROPERTY.NAME)) ||
                            (Array.isArray(PARTNER_USER_PROPERTY.FROM) && PARTNER_USER_PROPERTY.FROM.includes(SOURCE_USER_PROPERTY.NAME));

                        const TO_SOURCE =
                            (Array.isArray(SOURCE_USER_PROPERTY.FROM) && SOURCE_USER_PROPERTY.FROM.includes(PARTNER_USER_PROPERTY.NAME)) ||
                            (Array.isArray(PARTNER_USER_PROPERTY.TO) && PARTNER_USER_PROPERTY.TO.includes(SOURCE_USER_PROPERTY.NAME));

                        if (!BOTH_NAME_MATCH && !TO_PARTNER && !TO_SOURCE)
                        {
                            continue;
                        }

                        let WIRE_DIRECTION = 0;
                        if (TO_PARTNER && TO_SOURCE)
                        {
                            WIRE_DIRECTION = 3;
                        }
                        else if (TO_PARTNER)
                        {
                            WIRE_DIRECTION = 2;
                        }
                        else if (TO_SOURCE)
                        {
                            WIRE_DIRECTION = 1;
                        }

                        // 2. Check anchor DIRECTION against the relative direction between source and partner nodes so only opposite facing edges (0<->2 or 1<->3) connect
                        // access DIRECTION from NODE.PROPERTIES[PROPERTY_ID]
                        
                        // direct access to compare directions of the anchors
                        const TO_SOURCE_DIRECTION = CANVAS_INSTANCE.ACTIVE_NODES[SOURCE_ANCHOR_METADATA.NODE_ID].PROPERTIES[SOURCE_ANCHOR_METADATA.NODE_PROPERTIES_ID].ANCHORS[SOURCE_ANCHOR_METADATA.ANCHOR_ID].DIRECTION;
                        const TO_PARTNER_DIRECTION = CANVAS_INSTANCE.ACTIVE_NODES[PARTNER_ANCHOR_METADATA.NODE_ID].PROPERTIES[PARTNER_ANCHOR_METADATA.NODE_PROPERTIES_ID].ANCHORS[PARTNER_ANCHOR_METADATA.ANCHOR_ID].DIRECTION;

                        // only allow opposing edges
                        if 
                        ( 
                            !( 
                                (TO_SOURCE_DIRECTION === 0 && TO_PARTNER_DIRECTION === 2) || (TO_SOURCE_DIRECTION === 2 && TO_PARTNER_DIRECTION === 0) ||
                                (TO_SOURCE_DIRECTION === 1 && TO_PARTNER_DIRECTION === 3) || (TO_SOURCE_DIRECTION === 3 && TO_PARTNER_DIRECTION === 1)
                            ) 
                        )
                        {
                            continue;
                        }

                        // Ensure the selected anchors are on the specific edges facing each other so other opposite-edge anchors do not form a second wire
                        const RELATIVE_DELTA_X = PARTNER_ACTIVE_NODE.WORLD_POSITION.X - SOURCE_ACTIVE_NODE.WORLD_POSITION.X;
                        const RELATIVE_DELTA_Y = PARTNER_ACTIVE_NODE.WORLD_POSITION.Y - SOURCE_ACTIVE_NODE.WORLD_POSITION.Y;
                        let EXPECTED_TO_PARTNER_DIRECTION = 0;
                        let EXPECTED_TO_SOURCE_DIRECTION = 0;

                        if (Math.abs(RELATIVE_DELTA_X) >= Math.abs(RELATIVE_DELTA_Y))
                        {
                            if (RELATIVE_DELTA_X >= 0)
                            {
                                EXPECTED_TO_PARTNER_DIRECTION = 2;
                                EXPECTED_TO_SOURCE_DIRECTION = 0;
                            }
                            else
                            {
                                EXPECTED_TO_PARTNER_DIRECTION = 0;
                                EXPECTED_TO_SOURCE_DIRECTION = 2;
                            }
                        }
                        else
                        {
                            if (RELATIVE_DELTA_Y >= 0)
                            {
                                EXPECTED_TO_PARTNER_DIRECTION = 3;
                                EXPECTED_TO_SOURCE_DIRECTION = 1;
                            }
                            else
                            {
                                EXPECTED_TO_PARTNER_DIRECTION = 1;
                                EXPECTED_TO_SOURCE_DIRECTION = 3;
                            }
                        }

                        if (TO_SOURCE_DIRECTION !== EXPECTED_TO_PARTNER_DIRECTION || TO_PARTNER_DIRECTION !== EXPECTED_TO_SOURCE_DIRECTION)
                        {
                            continue;
                        }


                        // 3. Check frontmatter on both nodes to see if either has a [[wikilink]] to the other in the matching property
                        let HAS_WIKILINK = false;

                        const SOURCE_LINK_LIST = SOURCE_FRONTMATTER[SOURCE_USER_PROPERTY.NAME];
                        if (Array.isArray(SOURCE_LINK_LIST))
                        {
                            for (const LINK_VALUE of SOURCE_LINK_LIST)
                            {
                                if (typeof LINK_VALUE !== "string")
                                {
                                    continue;
                                }

                                const WIKI_LINK = LINK_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                if (!WIKI_LINK)
                                {
                                    continue;
                                }

                                const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), SOURCE_FILE.path);
                                if (RESOLVED_FILE && RESOLVED_FILE.path === PARTNER_FILE.path)
                                {
                                    HAS_WIKILINK = true;
                                    break;
                                }
                            }
                        }

                        if (!HAS_WIKILINK)
                        {
                            const PARTNER_LINK_LIST = PARTNER_FRONTMATTER[PARTNER_USER_PROPERTY.NAME];
                            if (Array.isArray(PARTNER_LINK_LIST))
                            {
                                for (const LINK_VALUE of PARTNER_LINK_LIST)
                                {
                                    if (typeof LINK_VALUE !== "string")
                                    {
                                        continue;
                                    }

                                    const WIKI_LINK = LINK_VALUE.match(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/);
                                    if (!WIKI_LINK)
                                    {
                                        continue;
                                    }

                                    const RESOLVED_FILE = this.app.metadataCache.getFirstLinkpathDest(WIKI_LINK[1].trim(), PARTNER_FILE.path);
                                    if (RESOLVED_FILE && RESOLVED_FILE.path === SOURCE_FILE.path)
                                    {
                                        HAS_WIKILINK = true;
                                        break;
                                    }
                                }
                            }
                        }

                        if (!HAS_WIKILINK)
                        {
                            continue;
                        }

                        // 4. Check if this anchor pair already exists in UPDATED_WIRES
                        let IS_DUPLICATE_WIRE = false;
                        for (const EXISTING_WIRE of UPDATED_WIRES)
                        {
                            if
                            (
                                (EXISTING_WIRE.SOURCE_ANCHOR_ID === SOURCE_ANCHOR_INDEX && EXISTING_WIRE.PARTNER_ANCHOR_ID === PARTNER_ANCHOR_INDEX) ||
                                (EXISTING_WIRE.SOURCE_ANCHOR_ID === PARTNER_ANCHOR_INDEX && EXISTING_WIRE.PARTNER_ANCHOR_ID === SOURCE_ANCHOR_INDEX)
                            )
                            {
                                IS_DUPLICATE_WIRE = true;
                                break;
                            }

                            // Also guard against duplicate wires between the same node and property pair across different edges
                            const EXISTING_SOURCE_ANCHOR_METADATA = CANVAS_INSTANCE.ANCHORS[EXISTING_WIRE.SOURCE_ANCHOR_ID];
                            const EXISTING_PARTNER_ANCHOR_METADATA = CANVAS_INSTANCE.ANCHORS[EXISTING_WIRE.PARTNER_ANCHOR_ID];
                            if (EXISTING_SOURCE_ANCHOR_METADATA && EXISTING_PARTNER_ANCHOR_METADATA)
                            {
                                const SAME_FORWARD_CONNECTION =
                                    EXISTING_SOURCE_ANCHOR_METADATA.NODE_ID === SOURCE_ANCHOR_METADATA.NODE_ID &&
                                    EXISTING_SOURCE_ANCHOR_METADATA.PROPERTY_ID === SOURCE_ANCHOR_METADATA.PROPERTY_ID &&
                                    EXISTING_PARTNER_ANCHOR_METADATA.NODE_ID === PARTNER_ANCHOR_METADATA.NODE_ID &&
                                    EXISTING_PARTNER_ANCHOR_METADATA.PROPERTY_ID === PARTNER_ANCHOR_METADATA.PROPERTY_ID;

                                const SAME_REVERSE_CONNECTION =
                                    EXISTING_SOURCE_ANCHOR_METADATA.NODE_ID === PARTNER_ANCHOR_METADATA.NODE_ID &&
                                    EXISTING_SOURCE_ANCHOR_METADATA.PROPERTY_ID === PARTNER_ANCHOR_METADATA.PROPERTY_ID &&
                                    EXISTING_PARTNER_ANCHOR_METADATA.NODE_ID === SOURCE_ANCHOR_METADATA.NODE_ID &&
                                    EXISTING_PARTNER_ANCHOR_METADATA.PROPERTY_ID === SOURCE_ANCHOR_METADATA.PROPERTY_ID;

                                if (SAME_FORWARD_CONNECTION || SAME_REVERSE_CONNECTION)
                                {
                                    IS_DUPLICATE_WIRE = true;
                                    break;
                                }
                            }
                        }

                        // 5. Store non-duplicate wire into UPDATED_WIRES
                        if (!IS_DUPLICATE_WIRE)
                        {
                            UPDATED_WIRES.push
                            (
                                {
                                    SOURCE_ANCHOR_ID: SOURCE_ANCHOR_INDEX,
                                    PARTNER_ANCHOR_ID: PARTNER_ANCHOR_INDEX,
                                    DIRECTION: WIRE_DIRECTION
                                }
                            );
                        }
                    }
                }

                CANVAS_INSTANCE.WIRES = UPDATED_WIRES;

                // Build wire centerline geometry for all 5 styles (0: Straight, 1: Bezier, 2: Square, 3: Rounded Square, 4: Cubic) and stamp wire index layer
                let WIRE_STYLE = 0;
                if (this.SETTINGS.VISUAL.WIRE_STYLE !== undefined && this.SETTINGS.VISUAL.WIRE_STYLE !== null)
                {
                    WIRE_STYLE = this.SETTINGS.VISUAL.WIRE_STYLE;
                }

                for (let WIRE_INDEX = 0; WIRE_INDEX < CANVAS_INSTANCE.WIRES.length; WIRE_INDEX++)
                {
                    const WIRE = CANVAS_INSTANCE.WIRES[WIRE_INDEX];
                    const SOURCE_ANCHOR_METADATA = CANVAS_INSTANCE.ANCHORS[WIRE.SOURCE_ANCHOR_ID];
                    const PARTNER_ANCHOR_METADATA = CANVAS_INSTANCE.ANCHORS[WIRE.PARTNER_ANCHOR_ID];

                    if (!SOURCE_ANCHOR_METADATA || !PARTNER_ANCHOR_METADATA)
                    {
                        continue;
                    }

                    const SOURCE_ANCHOR = CANVAS_INSTANCE.ACTIVE_NODES[SOURCE_ANCHOR_METADATA.NODE_ID]?.PROPERTIES[SOURCE_ANCHOR_METADATA.NODE_PROPERTIES_ID]?.ANCHORS[SOURCE_ANCHOR_METADATA.ANCHOR_ID];
                    const PARTNER_ANCHOR = CANVAS_INSTANCE.ACTIVE_NODES[PARTNER_ANCHOR_METADATA.NODE_ID]?.PROPERTIES[PARTNER_ANCHOR_METADATA.NODE_PROPERTIES_ID]?.ANCHORS[PARTNER_ANCHOR_METADATA.ANCHOR_ID];

                    if (!SOURCE_ANCHOR || !PARTNER_ANCHOR || !SOURCE_ANCHOR.POSITION || !PARTNER_ANCHOR.POSITION)
                    {
                        continue;
                    }

                    const START_X = SOURCE_ANCHOR.POSITION.x;
                    const START_Y = SOURCE_ANCHOR.POSITION.y;
                    const END_X = PARTNER_ANCHOR.POSITION.x;
                    const END_Y = PARTNER_ANCHOR.POSITION.y;
                    const DELTA_X = END_X - START_X;
                    const DELTA_Y = END_Y - START_Y;
                    const WIRE_LENGTH = Math.hypot(DELTA_X, DELTA_Y);
                    if (WIRE_LENGTH < 0.01)
                    {
                        continue;
                    }

                    const SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[SOURCE_ANCHOR_METADATA.PROPERTY_ID];
                    const PARTNER_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[PARTNER_ANCHOR_METADATA.PROPERTY_ID];

                    let SOURCE_WIDTH = 3;
                    if (SOURCE_USER_PROPERTY && SOURCE_USER_PROPERTY.VISUAL && SOURCE_USER_PROPERTY.VISUAL.WIRE_WIDTH !== undefined)
                    {
                        SOURCE_WIDTH = SOURCE_USER_PROPERTY.VISUAL.WIRE_WIDTH;
                    }
                    let TARGET_WIDTH = 3;
                    if (PARTNER_USER_PROPERTY && PARTNER_USER_PROPERTY.VISUAL && PARTNER_USER_PROPERTY.VISUAL.WIRE_WIDTH !== undefined)
                    {
                        TARGET_WIDTH = PARTNER_USER_PROPERTY.VISUAL.WIRE_WIDTH;
                    }

                    // Pre-parse endpoint colours, opacities, and arrow sizes once per REFRESH
                    let SOURCE_COLOUR = "#ffffff";
                    if (SOURCE_USER_PROPERTY && SOURCE_USER_PROPERTY.COLOUR)
                    {
                        SOURCE_COLOUR = SOURCE_USER_PROPERTY.COLOUR;
                    }
                    let TARGET_COLOUR = "#ffffff";
                    if (PARTNER_USER_PROPERTY && PARTNER_USER_PROPERTY.COLOUR)
                    {
                        TARGET_COLOUR = PARTNER_USER_PROPERTY.COLOUR;
                    }

                    let SOURCE_OPACITY = 1.0;
                    if (SOURCE_USER_PROPERTY && SOURCE_USER_PROPERTY.VISUAL && SOURCE_USER_PROPERTY.VISUAL.WIRE_OPACITY !== undefined)
                    {
                        SOURCE_OPACITY = SOURCE_USER_PROPERTY.VISUAL.WIRE_OPACITY;
                    }
                    let TARGET_OPACITY = 1.0;
                    if (PARTNER_USER_PROPERTY && PARTNER_USER_PROPERTY.VISUAL && PARTNER_USER_PROPERTY.VISUAL.WIRE_OPACITY !== undefined)
                    {
                        TARGET_OPACITY = PARTNER_USER_PROPERTY.VISUAL.WIRE_OPACITY;
                    }

                    let SOURCE_ARROW_SIZE = 10;
                    if (SOURCE_USER_PROPERTY && SOURCE_USER_PROPERTY.VISUAL && SOURCE_USER_PROPERTY.VISUAL.ARROW_SIZE !== undefined)
                    {
                        SOURCE_ARROW_SIZE = SOURCE_USER_PROPERTY.VISUAL.ARROW_SIZE;
                    }
                    let TARGET_ARROW_SIZE = 10;
                    if (PARTNER_USER_PROPERTY && PARTNER_USER_PROPERTY.VISUAL && PARTNER_USER_PROPERTY.VISUAL.ARROW_SIZE !== undefined)
                    {
                        TARGET_ARROW_SIZE = PARTNER_USER_PROPERTY.VISUAL.ARROW_SIZE;
                    }

                    let SOURCE_RED = 255;
                    let SOURCE_GREEN = 255;
                    let SOURCE_BLUE = 255;
                    if (/^#[0-9A-Fa-f]{6}$/.test(SOURCE_COLOUR))
                    {
                        SOURCE_RED = parseInt(SOURCE_COLOUR.slice(1, 3), 16);
                        SOURCE_GREEN = parseInt(SOURCE_COLOUR.slice(3, 5), 16);
                        SOURCE_BLUE = parseInt(SOURCE_COLOUR.slice(5, 7), 16);
                    }

                    let TARGET_RED = 255;
                    let TARGET_GREEN = 255;
                    let TARGET_BLUE = 255;
                    if (/^#[0-9A-Fa-f]{6}$/.test(TARGET_COLOUR))
                    {
                        TARGET_RED = parseInt(TARGET_COLOUR.slice(1, 3), 16);
                        TARGET_GREEN = parseInt(TARGET_COLOUR.slice(3, 5), 16);
                        TARGET_BLUE = parseInt(TARGET_COLOUR.slice(5, 7), 16);
                    }

                    let RAW_PATH_POINTS = [];
                    if (WIRE_STYLE === 1 || WIRE_STYLE === 4)
                    {
                        let SOURCE_NORMAL_X = 0;
                        let SOURCE_NORMAL_Y = 1;
                        if (SOURCE_ANCHOR.DIRECTION === 0)
                        {
                            SOURCE_NORMAL_X = -1;
                            SOURCE_NORMAL_Y = 0;
                        }
                        else if (SOURCE_ANCHOR.DIRECTION === 1)
                        {
                            SOURCE_NORMAL_X = 0;
                            SOURCE_NORMAL_Y = -1;
                        }
                        else if (SOURCE_ANCHOR.DIRECTION === 2)
                        {
                            SOURCE_NORMAL_X = 1;
                            SOURCE_NORMAL_Y = 0;
                        }

                        let TARGET_NORMAL_X = 0;
                        let TARGET_NORMAL_Y = 1;
                        if (PARTNER_ANCHOR.DIRECTION === 0)
                        {
                            TARGET_NORMAL_X = -1;
                            TARGET_NORMAL_Y = 0;
                        }
                        else if (PARTNER_ANCHOR.DIRECTION === 1)
                        {
                            TARGET_NORMAL_X = 0;
                            TARGET_NORMAL_Y = -1;
                        }
                        else if (PARTNER_ANCHOR.DIRECTION === 2)
                        {
                            TARGET_NORMAL_X = 1;
                            TARGET_NORMAL_Y = 0;
                        }

                        let CONTROL_DISTANCE = Math.max(35, WIRE_LENGTH * 0.35);
                        if (WIRE_STYLE === 4)
                        {
                            CONTROL_DISTANCE = Math.max(50, Math.max(Math.abs(DELTA_X), Math.abs(DELTA_Y)) * 0.65);
                        }

                        const CONTROL_POINT_ONE_X = START_X + (SOURCE_NORMAL_X * CONTROL_DISTANCE);
                        const CONTROL_POINT_ONE_Y = START_Y + (SOURCE_NORMAL_Y * CONTROL_DISTANCE);
                        const CONTROL_POINT_TWO_X = END_X + (TARGET_NORMAL_X * CONTROL_DISTANCE);
                        const CONTROL_POINT_TWO_Y = END_Y + (TARGET_NORMAL_Y * CONTROL_DISTANCE);

                        const CURVE_SAMPLE_STEPS = 32;
                        for (let STEP_INDEX = 0; STEP_INDEX <= CURVE_SAMPLE_STEPS; STEP_INDEX++)
                        {
                            const PARAMETER = STEP_INDEX / CURVE_SAMPLE_STEPS;
                            const INVERSE_PARAMETER = 1 - PARAMETER;
                            RAW_PATH_POINTS.push({
                                X: ((INVERSE_PARAMETER ** 3) * START_X)
                                    + (3 * (INVERSE_PARAMETER ** 2) * PARAMETER * CONTROL_POINT_ONE_X)
                                    + (3 * INVERSE_PARAMETER * (PARAMETER ** 2) * CONTROL_POINT_TWO_X)
                                    + ((PARAMETER ** 3) * END_X),
                                Y: ((INVERSE_PARAMETER ** 3) * START_Y)
                                    + (3 * (INVERSE_PARAMETER ** 2) * PARAMETER * CONTROL_POINT_ONE_Y)
                                    + (3 * INVERSE_PARAMETER * (PARAMETER ** 2) * CONTROL_POINT_TWO_Y)
                                    + ((PARAMETER ** 3) * END_Y)
                            });
                        }
                    }
                    else if (WIRE_STYLE === 2 || WIRE_STYLE === 3)
                    {
                        const SOURCE_IS_HORIZONTAL = (SOURCE_ANCHOR.DIRECTION === 0 || SOURCE_ANCHOR.DIRECTION === 2);
                        const TARGET_IS_HORIZONTAL = (PARTNER_ANCHOR.DIRECTION === 0 || PARTNER_ANCHOR.DIRECTION === 2);
                        let ORTHOGONAL_WAYPOINTS = [];

                        if (SOURCE_IS_HORIZONTAL && TARGET_IS_HORIZONTAL)
                        {
                            const MIDDLE_X = (START_X + END_X) * 0.5;
                            ORTHOGONAL_WAYPOINTS = [
                                { X: START_X, Y: START_Y },
                                { X: MIDDLE_X, Y: START_Y },
                                { X: MIDDLE_X, Y: END_Y },
                                { X: END_X, Y: END_Y }
                            ];
                        }
                        else if (!SOURCE_IS_HORIZONTAL && !TARGET_IS_HORIZONTAL)
                        {
                            const MIDDLE_Y = (START_Y + END_Y) * 0.5;
                            ORTHOGONAL_WAYPOINTS = [
                                { X: START_X, Y: START_Y },
                                { X: START_X, Y: MIDDLE_Y },
                                { X: END_X, Y: MIDDLE_Y },
                                { X: END_X, Y: END_Y }
                            ];
                        }
                        else if (SOURCE_IS_HORIZONTAL && !TARGET_IS_HORIZONTAL)
                        {
                            ORTHOGONAL_WAYPOINTS = [
                                { X: START_X, Y: START_Y },
                                { X: END_X, Y: START_Y },
                                { X: END_X, Y: END_Y }
                            ];
                        }
                        else
                        {
                            ORTHOGONAL_WAYPOINTS = [
                                { X: START_X, Y: START_Y },
                                { X: START_X, Y: END_Y },
                                { X: END_X, Y: END_Y }
                            ];
                        }

                        if (WIRE_STYLE === 2)
                        {
                            RAW_PATH_POINTS = ORTHOGONAL_WAYPOINTS;
                        }
                        else
                        {
                            const MAXIMUM_CORNER_RADIUS = 18;
                            RAW_PATH_POINTS.push(ORTHOGONAL_WAYPOINTS[0]);
                            for (let WAYPOINT_INDEX = 1; WAYPOINT_INDEX < ORTHOGONAL_WAYPOINTS.length - 1; WAYPOINT_INDEX++)
                            {
                                const PREVIOUS_POINT = ORTHOGONAL_WAYPOINTS[WAYPOINT_INDEX - 1];
                                const CORNER_POINT = ORTHOGONAL_WAYPOINTS[WAYPOINT_INDEX];
                                const NEXT_POINT = ORTHOGONAL_WAYPOINTS[WAYPOINT_INDEX + 1];

                                const INCOMING_DELTA_X = CORNER_POINT.X - PREVIOUS_POINT.X;
                                const INCOMING_DELTA_Y = CORNER_POINT.Y - PREVIOUS_POINT.Y;
                                const INCOMING_LENGTH = Math.hypot(INCOMING_DELTA_X, INCOMING_DELTA_Y);

                                const OUTGOING_DELTA_X = NEXT_POINT.X - CORNER_POINT.X;
                                const OUTGOING_DELTA_Y = NEXT_POINT.Y - CORNER_POINT.Y;
                                const OUTGOING_LENGTH = Math.hypot(OUTGOING_DELTA_X, OUTGOING_DELTA_Y);

                                const CORNER_RADIUS = Math.min(MAXIMUM_CORNER_RADIUS, INCOMING_LENGTH * 0.45, OUTGOING_LENGTH * 0.45);
                                if (CORNER_RADIUS > 0.5)
                                {
                                    const ENTRY_X = CORNER_POINT.X - ((INCOMING_DELTA_X / INCOMING_LENGTH) * CORNER_RADIUS);
                                    const ENTRY_Y = CORNER_POINT.Y - ((INCOMING_DELTA_Y / INCOMING_LENGTH) * CORNER_RADIUS);
                                    const EXIT_X = CORNER_POINT.X + ((OUTGOING_DELTA_X / OUTGOING_LENGTH) * CORNER_RADIUS);
                                    const EXIT_Y = CORNER_POINT.Y + ((OUTGOING_DELTA_Y / OUTGOING_LENGTH) * CORNER_RADIUS);

                                    RAW_PATH_POINTS.push({ X: ENTRY_X, Y: ENTRY_Y });
                                    const FILLET_STEPS = 4;
                                    for (let FILLET_INDEX = 1; FILLET_INDEX <= FILLET_STEPS; FILLET_INDEX++)
                                    {
                                        const PARAMETER = FILLET_INDEX / FILLET_STEPS;
                                        const INVERSE_PARAMETER = 1 - PARAMETER;
                                        RAW_PATH_POINTS.push({
                                            X: (INVERSE_PARAMETER * INVERSE_PARAMETER * ENTRY_X) + (2 * INVERSE_PARAMETER * PARAMETER * CORNER_POINT.X) + (PARAMETER * PARAMETER * EXIT_X),
                                            Y: (INVERSE_PARAMETER * INVERSE_PARAMETER * ENTRY_Y) + (2 * INVERSE_PARAMETER * PARAMETER * CORNER_POINT.Y) + (PARAMETER * PARAMETER * EXIT_Y)
                                        });
                                    }
                                }
                                else
                                {
                                    RAW_PATH_POINTS.push(CORNER_POINT);
                                }
                            }
                            RAW_PATH_POINTS.push(ORTHOGONAL_WAYPOINTS[ORTHOGONAL_WAYPOINTS.length - 1]);
                        }
                    }
                    else
                    {
                        RAW_PATH_POINTS = [
                            { X: START_X, Y: START_Y },
                            { X: END_X, Y: END_Y }
                        ];
                    }

                    // Deduplicate consecutive near-identical points so miter normals never degenerate
                    const CLEAN_PATH_POINTS = [];
                    for (const PATH_POINT of RAW_PATH_POINTS)
                    {
                        if (CLEAN_PATH_POINTS.length === 0)
                        {
                            CLEAN_PATH_POINTS.push(PATH_POINT);
                        }
                        else
                        {
                            const PREVIOUS_CLEAN = CLEAN_PATH_POINTS[CLEAN_PATH_POINTS.length - 1];
                            if (Math.hypot(PATH_POINT.X - PREVIOUS_CLEAN.X, PATH_POINT.Y - PREVIOUS_CLEAN.Y) > 0.05)
                            {
                                CLEAN_PATH_POINTS.push(PATH_POINT);
                            }
                        }
                    }
                    if (CLEAN_PATH_POINTS.length === 1)
                    {
                        CLEAN_PATH_POINTS.push({ X: END_X, Y: END_Y });
                    }

                    const CUMULATIVE_LENGTHS = [0];
                    const WIRE_SEGMENTS = [];
                    let TOTAL_ARC_LENGTH = 0;
                    let BOUND_MINIMUM_X = Infinity;
                    let BOUND_MAXIMUM_X = -Infinity;
                    let BOUND_MINIMUM_Y = Infinity;
                    let BOUND_MAXIMUM_Y = -Infinity;

                    for (let POINT_INDEX = 0; POINT_INDEX < CLEAN_PATH_POINTS.length; POINT_INDEX++)
                    {
                        const CURRENT_POINT = CLEAN_PATH_POINTS[POINT_INDEX];
                        if (CURRENT_POINT.X < BOUND_MINIMUM_X) BOUND_MINIMUM_X = CURRENT_POINT.X;
                        if (CURRENT_POINT.X > BOUND_MAXIMUM_X) BOUND_MAXIMUM_X = CURRENT_POINT.X;
                        if (CURRENT_POINT.Y < BOUND_MINIMUM_Y) BOUND_MINIMUM_Y = CURRENT_POINT.Y;
                        if (CURRENT_POINT.Y > BOUND_MAXIMUM_Y) BOUND_MAXIMUM_Y = CURRENT_POINT.Y;

                        if (POINT_INDEX > 0)
                        {
                            const PREVIOUS_POINT = CLEAN_PATH_POINTS[POINT_INDEX - 1];
                            const SEGMENT_LENGTH = Math.hypot(CURRENT_POINT.X - PREVIOUS_POINT.X, CURRENT_POINT.Y - PREVIOUS_POINT.Y);
                            TOTAL_ARC_LENGTH += SEGMENT_LENGTH;
                            CUMULATIVE_LENGTHS.push(TOTAL_ARC_LENGTH);
                            WIRE_SEGMENTS.push({
                                START_X: PREVIOUS_POINT.X,
                                START_Y: PREVIOUS_POINT.Y,
                                END_X: CURRENT_POINT.X,
                                END_Y: CURRENT_POINT.Y,
                                LENGTH: SEGMENT_LENGTH
                            });
                        }
                    }

                    const CHORD_ANGLE = Math.atan2(DELTA_Y, DELTA_X);
                    const CENTERLINE_POINTS = [];
                    const LAST_POINT_INDEX = CLEAN_PATH_POINTS.length - 1;
                    for (let POINT_INDEX = 0; POINT_INDEX < CLEAN_PATH_POINTS.length; POINT_INDEX++)
                    {
                        const CURRENT_POINT = CLEAN_PATH_POINTS[POINT_INDEX];
                        let RATIO = 0;
                        if (TOTAL_ARC_LENGTH > 0.0001)
                        {
                            RATIO = CUMULATIVE_LENGTHS[POINT_INDEX] / TOTAL_ARC_LENGTH;
                        }

                        let INCOMING_TANGENT_X = Math.cos(CHORD_ANGLE);
                        let INCOMING_TANGENT_Y = Math.sin(CHORD_ANGLE);
                        if (POINT_INDEX > 0)
                        {
                            const PREVIOUS_POINT = CLEAN_PATH_POINTS[POINT_INDEX - 1];
                            const INCOMING_LENGTH = Math.hypot(CURRENT_POINT.X - PREVIOUS_POINT.X, CURRENT_POINT.Y - PREVIOUS_POINT.Y);
                            if (INCOMING_LENGTH > 0.0001)
                            {
                                INCOMING_TANGENT_X = (CURRENT_POINT.X - PREVIOUS_POINT.X) / INCOMING_LENGTH;
                                INCOMING_TANGENT_Y = (CURRENT_POINT.Y - PREVIOUS_POINT.Y) / INCOMING_LENGTH;
                            }
                        }

                        let OUTGOING_TANGENT_X = INCOMING_TANGENT_X;
                        let OUTGOING_TANGENT_Y = INCOMING_TANGENT_Y;
                        if (POINT_INDEX < LAST_POINT_INDEX)
                        {
                            const NEXT_POINT = CLEAN_PATH_POINTS[POINT_INDEX + 1];
                            const OUTGOING_LENGTH = Math.hypot(NEXT_POINT.X - CURRENT_POINT.X, NEXT_POINT.Y - CURRENT_POINT.Y);
                            if (OUTGOING_LENGTH > 0.0001)
                            {
                                OUTGOING_TANGENT_X = (NEXT_POINT.X - CURRENT_POINT.X) / OUTGOING_LENGTH;
                                OUTGOING_TANGENT_Y = (NEXT_POINT.Y - CURRENT_POINT.Y) / OUTGOING_LENGTH;
                            }
                        }

                        let UNIT_NORMAL_X = -OUTGOING_TANGENT_Y;
                        let UNIT_NORMAL_Y = OUTGOING_TANGENT_X;
                        let TANGENT_ANGLE = Math.atan2(OUTGOING_TANGENT_Y, OUTGOING_TANGENT_X);
                        let MITER_SCALE = 1.0;

                        if (POINT_INDEX === 0)
                        {
                            TANGENT_ANGLE = Math.atan2(OUTGOING_TANGENT_Y, OUTGOING_TANGENT_X);
                            UNIT_NORMAL_X = -OUTGOING_TANGENT_Y;
                            UNIT_NORMAL_Y = OUTGOING_TANGENT_X;
                        }
                        else if (POINT_INDEX === LAST_POINT_INDEX)
                        {
                            TANGENT_ANGLE = Math.atan2(INCOMING_TANGENT_Y, INCOMING_TANGENT_X);
                            UNIT_NORMAL_X = -INCOMING_TANGENT_Y;
                            UNIT_NORMAL_Y = INCOMING_TANGENT_X;
                        }
                        else
                        {
                            const INCOMING_NORMAL_X = -INCOMING_TANGENT_Y;
                            const INCOMING_NORMAL_Y = INCOMING_TANGENT_X;
                            const OUTGOING_NORMAL_X = -OUTGOING_TANGENT_Y;
                            const OUTGOING_NORMAL_Y = OUTGOING_TANGENT_X;
                            const BISECTOR_X = INCOMING_NORMAL_X + OUTGOING_NORMAL_X;
                            const BISECTOR_Y = INCOMING_NORMAL_Y + OUTGOING_NORMAL_Y;
                            const BISECTOR_LENGTH = Math.hypot(BISECTOR_X, BISECTOR_Y);
                            if (BISECTOR_LENGTH > 0.0001)
                            {
                                UNIT_NORMAL_X = BISECTOR_X / BISECTOR_LENGTH;
                                UNIT_NORMAL_Y = BISECTOR_Y / BISECTOR_LENGTH;
                                const DOT_PRODUCT = (UNIT_NORMAL_X * OUTGOING_NORMAL_X) + (UNIT_NORMAL_Y * OUTGOING_NORMAL_Y);
                                MITER_SCALE = 1.0 / Math.max(0.35, DOT_PRODUCT);
                            }
                        }

                        CENTERLINE_POINTS.push({
                            X: CURRENT_POINT.X,
                            Y: CURRENT_POINT.Y,
                            NORMAL_X: UNIT_NORMAL_X,
                            NORMAL_Y: UNIT_NORMAL_Y,
                            TANGENT_ANGLE: TANGENT_ANGLE,
                            RATIO: RATIO,
                            MITER_SCALE: MITER_SCALE
                        });
                    }

                    let OUTGOING_ARROW_X = START_X + (DELTA_X * 0.7);
                    let OUTGOING_ARROW_Y = START_Y + (DELTA_Y * 0.7);
                    let OUTGOING_ARROW_ANGLE = CHORD_ANGLE;
                    let INCOMING_ARROW_X = START_X + (DELTA_X * 0.3);
                    let INCOMING_ARROW_Y = START_Y + (DELTA_Y * 0.3);
                    let INCOMING_ARROW_ANGLE = CHORD_ANGLE + Math.PI;

                    if (TOTAL_ARC_LENGTH > 1 && WIRE_SEGMENTS.length > 0)
                    {
                        const OUTGOING_TARGET_DISTANCE = TOTAL_ARC_LENGTH * 0.7;
                        let ACCUMULATED_DISTANCE = 0;
                        for (let SEGMENT_INDEX = 0; SEGMENT_INDEX < WIRE_SEGMENTS.length; SEGMENT_INDEX++)
                        {
                            const CURRENT_SEGMENT = WIRE_SEGMENTS[SEGMENT_INDEX];
                            if ((ACCUMULATED_DISTANCE + CURRENT_SEGMENT.LENGTH) >= OUTGOING_TARGET_DISTANCE || SEGMENT_INDEX === (WIRE_SEGMENTS.length - 1))
                            {
                                let SEGMENT_RATIO = 0;
                                if (CURRENT_SEGMENT.LENGTH > 0.0001)
                                {
                                    SEGMENT_RATIO = (OUTGOING_TARGET_DISTANCE - ACCUMULATED_DISTANCE) / CURRENT_SEGMENT.LENGTH;
                                }
                                OUTGOING_ARROW_X = CURRENT_SEGMENT.START_X + ((CURRENT_SEGMENT.END_X - CURRENT_SEGMENT.START_X) * SEGMENT_RATIO);
                                OUTGOING_ARROW_Y = CURRENT_SEGMENT.START_Y + ((CURRENT_SEGMENT.END_Y - CURRENT_SEGMENT.START_Y) * SEGMENT_RATIO);
                                OUTGOING_ARROW_ANGLE = Math.atan2(CURRENT_SEGMENT.END_Y - CURRENT_SEGMENT.START_Y, CURRENT_SEGMENT.END_X - CURRENT_SEGMENT.START_X);
                                break;
                            }
                            ACCUMULATED_DISTANCE += CURRENT_SEGMENT.LENGTH;
                        }

                        const INCOMING_TARGET_DISTANCE = TOTAL_ARC_LENGTH * 0.3;
                        ACCUMULATED_DISTANCE = 0;
                        for (let SEGMENT_INDEX = 0; SEGMENT_INDEX < WIRE_SEGMENTS.length; SEGMENT_INDEX++)
                        {
                            const CURRENT_SEGMENT = WIRE_SEGMENTS[SEGMENT_INDEX];
                            if ((ACCUMULATED_DISTANCE + CURRENT_SEGMENT.LENGTH) >= INCOMING_TARGET_DISTANCE || SEGMENT_INDEX === (WIRE_SEGMENTS.length - 1))
                            {
                                let SEGMENT_RATIO = 0;
                                if (CURRENT_SEGMENT.LENGTH > 0.0001)
                                {
                                    SEGMENT_RATIO = (INCOMING_TARGET_DISTANCE - ACCUMULATED_DISTANCE) / CURRENT_SEGMENT.LENGTH;
                                }
                                INCOMING_ARROW_X = CURRENT_SEGMENT.START_X + ((CURRENT_SEGMENT.END_X - CURRENT_SEGMENT.START_X) * SEGMENT_RATIO);
                                INCOMING_ARROW_Y = CURRENT_SEGMENT.START_Y + ((CURRENT_SEGMENT.END_Y - CURRENT_SEGMENT.START_Y) * SEGMENT_RATIO);
                                INCOMING_ARROW_ANGLE = Math.atan2(CURRENT_SEGMENT.END_Y - CURRENT_SEGMENT.START_Y, CURRENT_SEGMENT.END_X - CURRENT_SEGMENT.START_X) + Math.PI;
                                break;
                            }
                            ACCUMULATED_DISTANCE += CURRENT_SEGMENT.LENGTH;
                        }
                    }

                    WIRE.START_X = START_X;
                    WIRE.START_Y = START_Y;
                    WIRE.END_X = END_X;
                    WIRE.END_Y = END_Y;
                    WIRE.WIRE_LENGTH = WIRE_LENGTH;
                    WIRE.MINIMUM_X = BOUND_MINIMUM_X;
                    WIRE.MAXIMUM_X = BOUND_MAXIMUM_X;
                    WIRE.MINIMUM_Y = BOUND_MINIMUM_Y;
                    WIRE.MAXIMUM_Y = BOUND_MAXIMUM_Y;
                    WIRE.CENTERLINE_POINTS = CENTERLINE_POINTS;
                    WIRE.OUTGOING_ARROW_X = OUTGOING_ARROW_X;
                    WIRE.OUTGOING_ARROW_Y = OUTGOING_ARROW_Y;
                    WIRE.OUTGOING_ARROW_ANGLE = OUTGOING_ARROW_ANGLE;
                    WIRE.INCOMING_ARROW_X = INCOMING_ARROW_X;
                    WIRE.INCOMING_ARROW_Y = INCOMING_ARROW_Y;
                    WIRE.INCOMING_ARROW_ANGLE = INCOMING_ARROW_ANGLE;

                    // Pre-compute arrowhead triangle vertices once in REFRESH so REDRAW avoids Math.cos/Math.sin per frame
                    WIRE.OUTGOING_ARROW_VERTICES = [
                        OUTGOING_ARROW_X + (SOURCE_ARROW_SIZE * Math.cos(OUTGOING_ARROW_ANGLE)),
                        OUTGOING_ARROW_Y + (SOURCE_ARROW_SIZE * Math.sin(OUTGOING_ARROW_ANGLE)),
                        OUTGOING_ARROW_X + (SOURCE_ARROW_SIZE * Math.cos(OUTGOING_ARROW_ANGLE + 2.4)),
                        OUTGOING_ARROW_Y + (SOURCE_ARROW_SIZE * Math.sin(OUTGOING_ARROW_ANGLE + 2.4)),
                        OUTGOING_ARROW_X + (SOURCE_ARROW_SIZE * Math.cos(OUTGOING_ARROW_ANGLE - 2.4)),
                        OUTGOING_ARROW_Y + (SOURCE_ARROW_SIZE * Math.sin(OUTGOING_ARROW_ANGLE - 2.4))
                    ];
                    WIRE.INCOMING_ARROW_VERTICES = [
                        INCOMING_ARROW_X + (TARGET_ARROW_SIZE * Math.cos(INCOMING_ARROW_ANGLE)),
                        INCOMING_ARROW_Y + (TARGET_ARROW_SIZE * Math.sin(INCOMING_ARROW_ANGLE)),
                        INCOMING_ARROW_X + (TARGET_ARROW_SIZE * Math.cos(INCOMING_ARROW_ANGLE + 2.4)),
                        INCOMING_ARROW_Y + (TARGET_ARROW_SIZE * Math.sin(INCOMING_ARROW_ANGLE + 2.4)),
                        INCOMING_ARROW_X + (TARGET_ARROW_SIZE * Math.cos(INCOMING_ARROW_ANGLE - 2.4)),
                        INCOMING_ARROW_Y + (TARGET_ARROW_SIZE * Math.sin(INCOMING_ARROW_ANGLE - 2.4))
                    ];

                    // Cache colour, width, and arrow styles for off-screen wires as well so pan/zoom REDRAW never reads undefined values

                    // Pre-cache parsed RGBA strings, inverted hover colours, and uniform-style flag so REDRAW skips regex/parseInt/gradient allocations
                    WIRE.SOURCE_WIDTH = SOURCE_WIDTH;
                    WIRE.TARGET_WIDTH = TARGET_WIDTH;
                    WIRE.SOURCE_ARROW_SIZE = SOURCE_ARROW_SIZE;
                    WIRE.TARGET_ARROW_SIZE = TARGET_ARROW_SIZE;
                    WIRE.SOURCE_RGBA = `rgba(${SOURCE_RED}, ${SOURCE_GREEN}, ${SOURCE_BLUE}, ${SOURCE_OPACITY})`;
                    WIRE.TARGET_RGBA = `rgba(${TARGET_RED}, ${TARGET_GREEN}, ${TARGET_BLUE}, ${TARGET_OPACITY})`;
                    WIRE.DRAW_SOURCE_COLOUR = `rgb(${SOURCE_RED}, ${SOURCE_GREEN}, ${SOURCE_BLUE})`;
                    WIRE.DRAW_TARGET_COLOUR = `rgb(${TARGET_RED}, ${TARGET_GREEN}, ${TARGET_BLUE})`;
                    WIRE.INVERTED_SOURCE_RGBA = `rgba(${255 - SOURCE_RED}, ${255 - SOURCE_GREEN}, ${255 - SOURCE_BLUE}, ${SOURCE_OPACITY})`;
                    WIRE.INVERTED_TARGET_RGBA = `rgba(${255 - TARGET_RED}, ${255 - TARGET_GREEN}, ${255 - TARGET_BLUE}, ${TARGET_OPACITY})`;
                    WIRE.INVERTED_DRAW_SOURCE_COLOUR = `rgb(${255 - SOURCE_RED}, ${255 - SOURCE_GREEN}, ${255 - SOURCE_BLUE})`;
                    WIRE.INVERTED_DRAW_TARGET_COLOUR = `rgb(${255 - TARGET_RED}, ${255 - TARGET_GREEN}, ${255 - TARGET_BLUE})`;
                    WIRE.HAS_UNIFORM_STYLE = (
                        SOURCE_RED === TARGET_RED &&
                        SOURCE_GREEN === TARGET_GREEN &&
                        SOURCE_BLUE === TARGET_BLUE &&
                        SOURCE_OPACITY === TARGET_OPACITY &&
                        SOURCE_WIDTH === TARGET_WIDTH
                    );
                }

                // Cancel any pending debounced index rebuild and flag immediate REDRAW + index layer build after REFRESH
                if (CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT !== null && CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT !== undefined)
                {
                    clearTimeout(CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT);
                    CANVAS_INSTANCE.INDEX_REBUILD_TIMEOUT = null;
                }
                CANVAS_INSTANCE.REDRAW = true;
                CANVAS_INSTANCE.REDRAW_INDEX_LAYERS = true;

            } // REFRESH END

            // REDRAW: Render containers, obstacles mask, anchors, wires (with uniform stroke fast path), and composite onto OUTPUT_LAYER_RASTER
            if (CANVAS_INSTANCE.REDRAW)
            {
                const ANCHOR_LAYER_RASTER = CANVAS_INSTANCE.MASTER_LAYERS.ANCHOR_LAYER_RASTER;
                const WIRE_LAYER_RASTER = CANVAS_INSTANCE.MASTER_LAYERS.WIRE_LAYER_RASTER;
                const ANCHOR_CONTAINER_LAYER_RASTER = CANVAS_INSTANCE.MASTER_LAYERS.ANCHOR_CONTAINER_LAYER_RASTER;
                const OUTPUT_LAYER_RASTER = CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_LAYER_RASTER;
                const OBSTACLES_MASK = CANVAS_INSTANCE.MASTER_LAYERS.OBSTACLES_MASK;

                const ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT = ANCHOR_CONTAINER_LAYER_RASTER.getContext("2d");
                const ANCHOR_LAYER_RASTER_CONTEXT = ANCHOR_LAYER_RASTER.getContext("2d");
                const WIRE_LAYER_RASTER_CONTEXT = WIRE_LAYER_RASTER.getContext("2d");
                const OUTPUT_LAYER_RASTER_CONTEXT = OUTPUT_LAYER_RASTER.getContext("2d");

                // Update active-node culling during pan/zoom REDRAW when REFRESH did not run so container and anchor stats stay accurate
                if (!CANVAS_INSTANCE.RECALCULATE_GRAPH && !CANVAS_INSTANCE.REFRESH)
                {
                    for (let ACTIVE_INDEX = 0; ACTIVE_INDEX < CANVAS_INSTANCE.ACTIVE_NODES.length; ACTIVE_INDEX++)
                    {
                        const ACTIVE_NODE = CANVAS_INSTANCE.ACTIVE_NODES[ACTIVE_INDEX];
                        const NODE_ENTRY = CANVAS_INSTANCE.ALL_NODES[ACTIVE_NODE.NODE_ID];
                        if (!NODE_ENTRY || !NODE_ENTRY.NODE)
                        {
                            continue;
                        }

                        let IS_CULLED = false;
                        if
                        (
                            VIEWPORT_BOUNDING_BOX &&
                            (
                                (NODE_ENTRY.NODE.x + NODE_ENTRY.NODE.width) < VIEWPORT_BOUNDING_BOX.minX ||
                                NODE_ENTRY.NODE.x > VIEWPORT_BOUNDING_BOX.maxX ||
                                (NODE_ENTRY.NODE.y + NODE_ENTRY.NODE.height) < VIEWPORT_BOUNDING_BOX.minY ||
                                NODE_ENTRY.NODE.y > VIEWPORT_BOUNDING_BOX.maxY
                            )
                        )
                        {
                            IS_CULLED = true;
                        }
                        ACTIVE_NODE.CULLED = IS_CULLED;
                        NODE_ENTRY.CULLED = IS_CULLED;
                    }

                    for (let ANCHOR_INDEX = 0; ANCHOR_INDEX < CANVAS_INSTANCE.ANCHORS.length; ANCHOR_INDEX++)
                    {
                        const ANCHOR_ENTRY = CANVAS_INSTANCE.ANCHORS[ANCHOR_INDEX];
                        const HALF_ANCHOR_SIZE = ANCHOR_ENTRY.ANCHOR_SIZE / 2;
                        let IS_CULLED = false;
                        if
                        (
                            VIEWPORT_BOUNDING_BOX &&
                            (
                                (ANCHOR_ENTRY.WORLD_X + HALF_ANCHOR_SIZE) < VIEWPORT_BOUNDING_BOX.minX ||
                                (ANCHOR_ENTRY.WORLD_X - HALF_ANCHOR_SIZE) > VIEWPORT_BOUNDING_BOX.maxX ||
                                (ANCHOR_ENTRY.WORLD_Y + HALF_ANCHOR_SIZE) < VIEWPORT_BOUNDING_BOX.minY ||
                                (ANCHOR_ENTRY.WORLD_Y - HALF_ANCHOR_SIZE) > VIEWPORT_BOUNDING_BOX.maxY
                            )
                        )
                        {
                            IS_CULLED = true;
                        }
                        ANCHOR_ENTRY.CULLED = IS_CULLED;
                    }
                }

                // Update obstacle culling and paint OBSTACLES_MASK once per REDRAW
                const OBSTACLES_MASK_CONTEXT = OBSTACLES_MASK.getContext("2d");
                OBSTACLES_MASK_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                OBSTACLES_MASK_CONTEXT.clearRect(0, 0, OBSTACLES_MASK.width, OBSTACLES_MASK.height);
                OBSTACLES_MASK_CONTEXT.setTransform(
                    DEVICE_PIXEL_RATIO * CANVAS_SCALE, 0,
                    0, DEVICE_PIXEL_RATIO * CANVAS_SCALE,
                    DEVICE_PIXEL_RATIO * OFFSET_X, DEVICE_PIXEL_RATIO * OFFSET_Y
                );
                OBSTACLES_MASK_CONTEXT.globalCompositeOperation = "source-over";
                OBSTACLES_MASK_CONTEXT.globalAlpha = 1.0;
                OBSTACLES_MASK_CONTEXT.fillStyle = "#000000";

                for (let OBSTACLE_INDEX = 0; OBSTACLE_INDEX < CANVAS_INSTANCE.ACTIVE_OBSTACLES.length; OBSTACLE_INDEX++)
                {
                    const OBSTACLE = CANVAS_INSTANCE.ACTIVE_OBSTACLES[OBSTACLE_INDEX];
                    const NODE_ENTRY = CANVAS_INSTANCE.ALL_NODES[OBSTACLE.NODE_ID];
                    if (!NODE_ENTRY || !NODE_ENTRY.NODE)
                    {
                        continue;
                    }

                    OBSTACLE.WORLD_POSITION.X = NODE_ENTRY.NODE.x + (NODE_ENTRY.NODE.width / 2);
                    OBSTACLE.WORLD_POSITION.Y = NODE_ENTRY.NODE.y + (NODE_ENTRY.NODE.height / 2);
                    OBSTACLE.WORLD_SIZE.WIDTH = NODE_ENTRY.NODE.width;
                    OBSTACLE.WORLD_SIZE.HEIGHT = NODE_ENTRY.NODE.height;

                    let IS_CULLED = false;
                    if
                    (
                        VIEWPORT_BOUNDING_BOX &&
                        (
                            (NODE_ENTRY.NODE.x + NODE_ENTRY.NODE.width) < VIEWPORT_BOUNDING_BOX.minX ||
                            NODE_ENTRY.NODE.x > VIEWPORT_BOUNDING_BOX.maxX ||
                            (NODE_ENTRY.NODE.y + NODE_ENTRY.NODE.height) < VIEWPORT_BOUNDING_BOX.minY ||
                            NODE_ENTRY.NODE.y > VIEWPORT_BOUNDING_BOX.maxY
                        )
                    )
                    {
                        IS_CULLED = true;
                    }
                    OBSTACLE.CULLED = IS_CULLED;
                    NODE_ENTRY.CULLED = IS_CULLED;

                    if (IS_CULLED)
                    {
                        continue;
                    }

                    const CARD_LEFT = NODE_ENTRY.NODE.x;
                    const CARD_TOP = NODE_ENTRY.NODE.y;
                    const CARD_WIDTH = NODE_ENTRY.NODE.width;
                    const CARD_HEIGHT = NODE_ENTRY.NODE.height;
                    const CARD_RADIUS = Math.min(6, CARD_WIDTH * 0.5, CARD_HEIGHT * 0.5);

                    OBSTACLES_MASK_CONTEXT.beginPath();
                    OBSTACLES_MASK_CONTEXT.roundRect(CARD_LEFT, CARD_TOP, CARD_WIDTH, CARD_HEIGHT, CARD_RADIUS);
                    OBSTACLES_MASK_CONTEXT.fill();
                }

                // 0. Draw visible anchor containers onto ANCHOR_CONTAINER_LAYER_RASTER
                const COMPUTED_STYLE = getComputedStyle(CANVAS_INSTANCE.VIEW.canvas.wrapperEl);
                const CONTAINER_BACKGROUND_COLOUR = COMPUTED_STYLE.getPropertyValue("--background-primary");
                const CONTAINER_BORDER_COLOUR = COMPUTED_STYLE.getPropertyValue("--divider-color");

                ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.clearRect(0, 0, ANCHOR_CONTAINER_LAYER_RASTER.width, ANCHOR_CONTAINER_LAYER_RASTER.height);
                ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.setTransform(
                    DEVICE_PIXEL_RATIO * CANVAS_SCALE, 0,
                    0, DEVICE_PIXEL_RATIO * CANVAS_SCALE,
                    DEVICE_PIXEL_RATIO * OFFSET_X, DEVICE_PIXEL_RATIO * OFFSET_Y
                );
                ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.fillStyle = CONTAINER_BACKGROUND_COLOUR;
                ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.strokeStyle = CONTAINER_BORDER_COLOUR;
                ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.lineWidth = 1;

                let RENDERED_CONTAINERS = 0;
                for (let CONTAINER_INDEX = 0; CONTAINER_INDEX < CANVAS_INSTANCE.CONTAINERS.length; CONTAINER_INDEX++)
                {
                    const CONTAINER_ENTRY = CANVAS_INSTANCE.CONTAINERS[CONTAINER_INDEX];
                    const OWNER_NODE = CANVAS_INSTANCE.ACTIVE_NODES[CONTAINER_ENTRY.ACTIVE_NODE_ID];
                    if (OWNER_NODE && OWNER_NODE.CULLED)
                    {
                        continue;
                    }

                    RENDERED_CONTAINERS += 1;
                    const CONTAINER_LEFT = CONTAINER_ENTRY.LEFT;
                    const CONTAINER_TOP = CONTAINER_ENTRY.TOP;
                    const CONTAINER_RIGHT = CONTAINER_LEFT + CONTAINER_ENTRY.WIDTH;
                    const CONTAINER_BOTTOM = CONTAINER_TOP + CONTAINER_ENTRY.HEIGHT;
                    const CONTAINER_RADIUS = CONTAINER_ENTRY.RADIUS;

                    ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.beginPath();
                    ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.roundRect(
                        CONTAINER_LEFT,
                        CONTAINER_TOP,
                        CONTAINER_ENTRY.WIDTH,
                        CONTAINER_ENTRY.HEIGHT,
                        CONTAINER_ENTRY.CORNER_RADII
                    );
                    ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.fill();

                    ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.beginPath();
                    if (CONTAINER_ENTRY.DIRECTION === 0)
                    {
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.moveTo(CONTAINER_RIGHT, CONTAINER_TOP);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_LEFT, CONTAINER_TOP, CONTAINER_LEFT, CONTAINER_BOTTOM, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_LEFT, CONTAINER_BOTTOM, CONTAINER_RIGHT, CONTAINER_BOTTOM, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.lineTo(CONTAINER_RIGHT, CONTAINER_BOTTOM);
                    }
                    else if (CONTAINER_ENTRY.DIRECTION === 1)
                    {
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.moveTo(CONTAINER_LEFT, CONTAINER_BOTTOM);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_LEFT, CONTAINER_TOP, CONTAINER_RIGHT, CONTAINER_TOP, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_RIGHT, CONTAINER_TOP, CONTAINER_RIGHT, CONTAINER_BOTTOM, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.lineTo(CONTAINER_RIGHT, CONTAINER_BOTTOM);
                    }
                    else if (CONTAINER_ENTRY.DIRECTION === 2)
                    {
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.moveTo(CONTAINER_LEFT, CONTAINER_TOP);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_RIGHT, CONTAINER_TOP, CONTAINER_RIGHT, CONTAINER_BOTTOM, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_RIGHT, CONTAINER_BOTTOM, CONTAINER_LEFT, CONTAINER_BOTTOM, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.lineTo(CONTAINER_LEFT, CONTAINER_BOTTOM);
                    }
                    else if (CONTAINER_ENTRY.DIRECTION === 3)
                    {
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.moveTo(CONTAINER_LEFT, CONTAINER_TOP);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_LEFT, CONTAINER_BOTTOM, CONTAINER_RIGHT, CONTAINER_BOTTOM, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.arcTo(CONTAINER_RIGHT, CONTAINER_BOTTOM, CONTAINER_RIGHT, CONTAINER_TOP, CONTAINER_RADIUS);
                        ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.lineTo(CONTAINER_RIGHT, CONTAINER_TOP);
                    }
                    ANCHOR_CONTAINER_LAYER_RASTER_CONTEXT.stroke();
                }
                CANVAS_INSTANCE.STATS.CONTAINERS = [RENDERED_CONTAINERS, CANVAS_INSTANCE.CONTAINERS.length];

                // 1. Draw visible anchors onto ANCHOR_LAYER_RASTER (dim incompatible anchors to 0.6 opacity while dragging)
                ANCHOR_LAYER_RASTER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                ANCHOR_LAYER_RASTER_CONTEXT.clearRect(0, 0, ANCHOR_LAYER_RASTER.width, ANCHOR_LAYER_RASTER.height);
                ANCHOR_LAYER_RASTER_CONTEXT.setTransform(
                    DEVICE_PIXEL_RATIO * CANVAS_SCALE, 0,
                    0, DEVICE_PIXEL_RATIO * CANVAS_SCALE,
                    DEVICE_PIXEL_RATIO * OFFSET_X, DEVICE_PIXEL_RATIO * OFFSET_Y
                );

                const IS_DRAGGING_THIS_CANVAS =
                    this.RUNTIME.CANVAS_PIPELINE.DRAGGING_WIRE &&
                    this.RUNTIME.CANVAS_PIPELINE.ACTIVE_INTERACTION_CANVAS === CANVAS_INSTANCE;
                let DRAG_SOURCE_METADATA = null;
                let DRAG_SOURCE_USER_PROPERTY = null;
                if (
                    IS_DRAGGING_THIS_CANVAS &&
                    this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX >= 0 &&
                    this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX < CANVAS_INSTANCE.ANCHORS.length
                )
                {
                    DRAG_SOURCE_METADATA = CANVAS_INSTANCE.ANCHORS[this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX];
                    DRAG_SOURCE_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[DRAG_SOURCE_METADATA.PROPERTY_ID];
                }

                let RENDERED_ANCHORS = 0;
                for (let ANCHOR_INDEX = 0; ANCHOR_INDEX < CANVAS_INSTANCE.ANCHORS.length; ANCHOR_INDEX++)
                {
                    const ANCHOR_ENTRY = CANVAS_INSTANCE.ANCHORS[ANCHOR_INDEX];
                    if (ANCHOR_ENTRY.CULLED)
                    {
                        continue;
                    }

                    RENDERED_ANCHORS += 1;
                    let ANCHOR_OPACITY = 1.0;
                    if (IS_DRAGGING_THIS_CANVAS && DRAG_SOURCE_METADATA && DRAG_SOURCE_USER_PROPERTY)
                    {
                        if (ANCHOR_INDEX === this.RUNTIME.CANVAS_PIPELINE.DRAG_SOURCE_ANCHOR_INDEX)
                        {
                            ANCHOR_OPACITY = 1.0;
                        }
                        else if (ANCHOR_ENTRY.NODE_ID === DRAG_SOURCE_METADATA.NODE_ID)
                        {
                            ANCHOR_OPACITY = 0.3;
                        }
                        else
                        {
                            const TARGET_USER_PROPERTY = this.SETTINGS.USER_PROPERTIES[ANCHOR_ENTRY.PROPERTY_ID];
                            let IS_COMPATIBLE = false;
                            if (TARGET_USER_PROPERTY)
                            {
                                const BOTH_NAME_MATCH = (DRAG_SOURCE_USER_PROPERTY.NAME === TARGET_USER_PROPERTY.NAME) &&
                                !(
                                    DRAG_SOURCE_USER_PROPERTY.TO?.length ||
                                    DRAG_SOURCE_USER_PROPERTY.FROM?.length ||
                                    TARGET_USER_PROPERTY.TO?.length ||
                                    TARGET_USER_PROPERTY.FROM?.length
                                );
                                const SOURCE_TO_TARGET = Array.isArray(DRAG_SOURCE_USER_PROPERTY.TO) && DRAG_SOURCE_USER_PROPERTY.TO.includes(TARGET_USER_PROPERTY.NAME);
                                const SOURCE_FROM_TARGET = Array.isArray(DRAG_SOURCE_USER_PROPERTY.FROM) && DRAG_SOURCE_USER_PROPERTY.FROM.includes(TARGET_USER_PROPERTY.NAME);
                                const TARGET_TO_SOURCE = Array.isArray(TARGET_USER_PROPERTY.TO) && TARGET_USER_PROPERTY.TO.includes(DRAG_SOURCE_USER_PROPERTY.NAME);
                                const TARGET_FROM_SOURCE = Array.isArray(TARGET_USER_PROPERTY.FROM) && TARGET_USER_PROPERTY.FROM.includes(DRAG_SOURCE_USER_PROPERTY.NAME);

                                if (BOTH_NAME_MATCH || SOURCE_TO_TARGET || SOURCE_FROM_TARGET || TARGET_TO_SOURCE || TARGET_FROM_SOURCE)
                                {
                                    IS_COMPATIBLE = true;
                                }
                            }

                            if (!IS_COMPATIBLE)
                            {
                                ANCHOR_OPACITY = 0.6;
                            }
                        }
                    }

                    ANCHOR_LAYER_RASTER_CONTEXT.globalAlpha = ANCHOR_OPACITY;
                    ANCHOR_LAYER_RASTER_CONTEXT.fillStyle = ANCHOR_ENTRY.COLOUR;
                    ANCHOR_LAYER_RASTER_CONTEXT.beginPath();
                    ANCHOR_LAYER_RASTER_CONTEXT.arc(
                        ANCHOR_ENTRY.WORLD_X,
                        ANCHOR_ENTRY.WORLD_Y,
                        ANCHOR_ENTRY.ANCHOR_SIZE / 2,
                        0,
                        Math.PI * 2
                    );
                    ANCHOR_LAYER_RASTER_CONTEXT.fill();

                    // Draw hover ring around the currently hovered or drag-targeted anchor
                    if (ANCHOR_INDEX === CANVAS_INSTANCE.HOVERED_ANCHOR_INDEX)
                    {
                        ANCHOR_LAYER_RASTER_CONTEXT.strokeStyle = "#ffffff";
                        ANCHOR_LAYER_RASTER_CONTEXT.lineWidth = 2;
                        ANCHOR_LAYER_RASTER_CONTEXT.stroke();
                    }
                }
                ANCHOR_LAYER_RASTER_CONTEXT.globalAlpha = 1.0;
                CANVAS_INSTANCE.STATS.ANCHORS = [RENDERED_ANCHORS, CANVAS_INSTANCE.ANCHORS.length];

                // 2. Draw wires onto WIRE_LAYER_RASTER using pre-cached colours/widths and stroke fast path for uniform wires
                WIRE_LAYER_RASTER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                WIRE_LAYER_RASTER_CONTEXT.clearRect(0, 0, WIRE_LAYER_RASTER.width, WIRE_LAYER_RASTER.height);
                WIRE_LAYER_RASTER_CONTEXT.setTransform(
                    DEVICE_PIXEL_RATIO * CANVAS_SCALE, 0,
                    0, DEVICE_PIXEL_RATIO * CANVAS_SCALE,
                    DEVICE_PIXEL_RATIO * OFFSET_X, DEVICE_PIXEL_RATIO * OFFSET_Y
                );
                WIRE_LAYER_RASTER_CONTEXT.globalCompositeOperation = "source-over";
                WIRE_LAYER_RASTER_CONTEXT.globalAlpha = 1.0;
                WIRE_LAYER_RASTER_CONTEXT.lineCap = "round";
                WIRE_LAYER_RASTER_CONTEXT.lineJoin = "round";

                // Batch uniform wires by style and arrowheads by colour so REDRAW submits one stroke/fill per shared style
                let RENDERED_WIRES = 0;
                const UNIFORM_WIRE_BATCHES = new Map();
                const ARROW_BATCHES = new Map();
                let HOVERED_WIRE = null;

                for (let WIRE_INDEX = 0; WIRE_INDEX < CANVAS_INSTANCE.WIRES.length; WIRE_INDEX++)
                {
                    const WIRE = CANVAS_INSTANCE.WIRES[WIRE_INDEX];
                    if (!WIRE.CENTERLINE_POINTS || WIRE.CENTERLINE_POINTS.length < 2)
                    {
                        continue;
                    }

                    if
                    (
                        VIEWPORT_BOUNDING_BOX &&
                        (
                            WIRE.MAXIMUM_X < VIEWPORT_BOUNDING_BOX.minX ||
                            WIRE.MINIMUM_X > VIEWPORT_BOUNDING_BOX.maxX ||
                            WIRE.MAXIMUM_Y < VIEWPORT_BOUNDING_BOX.minY ||
                            WIRE.MINIMUM_Y > VIEWPORT_BOUNDING_BOX.maxY
                        )
                    )
                    {
                        continue;
                    }

                    RENDERED_WIRES += 1;

                    if (WIRE_INDEX === CANVAS_INSTANCE.HOVERED_WIRE_INDEX)
                    {
                        HOVERED_WIRE = WIRE;
                        continue;
                    }

                    if (WIRE.HAS_UNIFORM_STYLE)
                    {
                        const BATCH_KEY = `${WIRE.SOURCE_RGBA}|${WIRE.SOURCE_WIDTH}`;
                        let WIRE_BATCH = UNIFORM_WIRE_BATCHES.get(BATCH_KEY);
                        if (!WIRE_BATCH)
                        {
                            WIRE_BATCH = {
                                STROKE_STYLE: WIRE.SOURCE_RGBA,
                                LINE_WIDTH: WIRE.SOURCE_WIDTH,
                                WIRES: []
                            };
                            UNIFORM_WIRE_BATCHES.set(BATCH_KEY, WIRE_BATCH);
                        }
                        WIRE_BATCH.WIRES.push(WIRE);
                    }
                    else
                    {
                        const POINT_COUNT = WIRE.CENTERLINE_POINTS.length;
                        const FIRST_POINT = WIRE.CENTERLINE_POINTS[0];
                        const LAST_POINT = WIRE.CENTERLINE_POINTS[POINT_COUNT - 1];
                        const START_RADIUS = WIRE.SOURCE_WIDTH * 0.5;
                        const END_RADIUS = WIRE.TARGET_WIDTH * 0.5;

                        const LINEAR_GRADIENT = WIRE_LAYER_RASTER_CONTEXT.createLinearGradient(WIRE.START_X, WIRE.START_Y, WIRE.END_X, WIRE.END_Y);
                        LINEAR_GRADIENT.addColorStop(0, WIRE.SOURCE_RGBA);
                        LINEAR_GRADIENT.addColorStop(0.3, WIRE.SOURCE_RGBA);
                        LINEAR_GRADIENT.addColorStop(0.7, WIRE.TARGET_RGBA);
                        LINEAR_GRADIENT.addColorStop(1, WIRE.TARGET_RGBA);
                        WIRE_LAYER_RASTER_CONTEXT.fillStyle = LINEAR_GRADIENT;

                        WIRE_LAYER_RASTER_CONTEXT.beginPath();
                        WIRE_LAYER_RASTER_CONTEXT.arc(
                            FIRST_POINT.X,
                            FIRST_POINT.Y,
                            START_RADIUS,
                            FIRST_POINT.TANGENT_ANGLE + (Math.PI / 2),
                            FIRST_POINT.TANGENT_ANGLE - (Math.PI / 2),
                            false
                        );
                        for (let POINT_INDEX = 1; POINT_INDEX < POINT_COUNT; POINT_INDEX++)
                        {
                            const SAMPLE_POINT = WIRE.CENTERLINE_POINTS[POINT_INDEX];
                            const SAMPLE_RADIUS = (START_RADIUS + ((END_RADIUS - START_RADIUS) * SAMPLE_POINT.RATIO)) * SAMPLE_POINT.MITER_SCALE;
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(
                                SAMPLE_POINT.X - (SAMPLE_POINT.NORMAL_X * SAMPLE_RADIUS),
                                SAMPLE_POINT.Y - (SAMPLE_POINT.NORMAL_Y * SAMPLE_RADIUS)
                            );
                        }
                        WIRE_LAYER_RASTER_CONTEXT.arc(
                            LAST_POINT.X,
                            LAST_POINT.Y,
                            END_RADIUS,
                            LAST_POINT.TANGENT_ANGLE - (Math.PI / 2),
                            LAST_POINT.TANGENT_ANGLE + (Math.PI / 2),
                            false
                        );
                        for (let POINT_INDEX = POINT_COUNT - 2; POINT_INDEX >= 0; POINT_INDEX--)
                        {
                            const SAMPLE_POINT = WIRE.CENTERLINE_POINTS[POINT_INDEX];
                            const SAMPLE_RADIUS = (START_RADIUS + ((END_RADIUS - START_RADIUS) * SAMPLE_POINT.RATIO)) * SAMPLE_POINT.MITER_SCALE;
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(
                                SAMPLE_POINT.X + (SAMPLE_POINT.NORMAL_X * SAMPLE_RADIUS),
                                SAMPLE_POINT.Y + (SAMPLE_POINT.NORMAL_Y * SAMPLE_RADIUS)
                            );
                        }
                        WIRE_LAYER_RASTER_CONTEXT.closePath();
                        WIRE_LAYER_RASTER_CONTEXT.fill();
                    }

                    if ((WIRE.DIRECTION === 1 || WIRE.DIRECTION === 3) && WIRE.WIRE_LENGTH > 1 && WIRE.OUTGOING_ARROW_VERTICES)
                    {
                        let SOURCE_ARROW_LIST = ARROW_BATCHES.get(WIRE.DRAW_SOURCE_COLOUR);
                        if (!SOURCE_ARROW_LIST)
                        {
                            SOURCE_ARROW_LIST = [];
                            ARROW_BATCHES.set(WIRE.DRAW_SOURCE_COLOUR, SOURCE_ARROW_LIST);
                        }
                        SOURCE_ARROW_LIST.push(WIRE.OUTGOING_ARROW_VERTICES);
                    }

                    if ((WIRE.DIRECTION === 2 || WIRE.DIRECTION === 3) && WIRE.WIRE_LENGTH > 1 && WIRE.INCOMING_ARROW_VERTICES)
                    {
                        let TARGET_ARROW_LIST = ARROW_BATCHES.get(WIRE.DRAW_TARGET_COLOUR);
                        if (!TARGET_ARROW_LIST)
                        {
                            TARGET_ARROW_LIST = [];
                            ARROW_BATCHES.set(WIRE.DRAW_TARGET_COLOUR, TARGET_ARROW_LIST);
                        }
                        TARGET_ARROW_LIST.push(WIRE.INCOMING_ARROW_VERTICES);
                    }
                }

                // Stroke each uniform wire bucket with a single beginPath() + stroke()
                for (const WIRE_BATCH of UNIFORM_WIRE_BATCHES.values())
                {
                    WIRE_LAYER_RASTER_CONTEXT.strokeStyle = WIRE_BATCH.STROKE_STYLE;
                    WIRE_LAYER_RASTER_CONTEXT.lineWidth = WIRE_BATCH.LINE_WIDTH;
                    WIRE_LAYER_RASTER_CONTEXT.beginPath();

                    for (const BATCHED_WIRE of WIRE_BATCH.WIRES)
                    {
                        const BATCHED_POINTS = BATCHED_WIRE.CENTERLINE_POINTS;
                        WIRE_LAYER_RASTER_CONTEXT.moveTo(BATCHED_POINTS[0].X, BATCHED_POINTS[0].Y);
                        for (let POINT_INDEX = 1; POINT_INDEX < BATCHED_POINTS.length; POINT_INDEX++)
                        {
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(BATCHED_POINTS[POINT_INDEX].X, BATCHED_POINTS[POINT_INDEX].Y);
                        }
                    }

                    WIRE_LAYER_RASTER_CONTEXT.stroke();
                }

                // Fill all arrowheads of the same colour with a single beginPath() + fill()
                for (const [ARROW_COLOUR, ARROW_TRIANGLES] of ARROW_BATCHES.entries())
                {
                    WIRE_LAYER_RASTER_CONTEXT.fillStyle = ARROW_COLOUR;
                    WIRE_LAYER_RASTER_CONTEXT.beginPath();

                    for (const ARROW_VERTICES of ARROW_TRIANGLES)
                    {
                        WIRE_LAYER_RASTER_CONTEXT.moveTo(ARROW_VERTICES[0], ARROW_VERTICES[1]);
                        WIRE_LAYER_RASTER_CONTEXT.lineTo(ARROW_VERTICES[2], ARROW_VERTICES[3]);
                        WIRE_LAYER_RASTER_CONTEXT.lineTo(ARROW_VERTICES[4], ARROW_VERTICES[5]);
                        WIRE_LAYER_RASTER_CONTEXT.closePath();
                    }

                    WIRE_LAYER_RASTER_CONTEXT.fill();
                }

                // Draw hovered wire and its arrowheads last so hover highlight stays on top
                if (HOVERED_WIRE)
                {
                    const POINT_COUNT = HOVERED_WIRE.CENTERLINE_POINTS.length;
                    const FIRST_POINT = HOVERED_WIRE.CENTERLINE_POINTS[0];
                    const LAST_POINT = HOVERED_WIRE.CENTERLINE_POINTS[POINT_COUNT - 1];

                    if (HOVERED_WIRE.HAS_UNIFORM_STYLE)
                    {
                        const HOVER_STROKE_WIDTH = HOVERED_WIRE.SOURCE_WIDTH + 6;
                        WIRE_LAYER_RASTER_CONTEXT.beginPath();
                        WIRE_LAYER_RASTER_CONTEXT.moveTo(FIRST_POINT.X, FIRST_POINT.Y);
                        for (let POINT_INDEX = 1; POINT_INDEX < POINT_COUNT; POINT_INDEX++)
                        {
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(
                                HOVERED_WIRE.CENTERLINE_POINTS[POINT_INDEX].X,
                                HOVERED_WIRE.CENTERLINE_POINTS[POINT_INDEX].Y
                            );
                        }

                        WIRE_LAYER_RASTER_CONTEXT.strokeStyle = "#ff2222";
                        WIRE_LAYER_RASTER_CONTEXT.lineWidth = HOVER_STROKE_WIDTH + 4;
                        WIRE_LAYER_RASTER_CONTEXT.stroke();

                        WIRE_LAYER_RASTER_CONTEXT.strokeStyle = HOVERED_WIRE.INVERTED_SOURCE_RGBA;
                        WIRE_LAYER_RASTER_CONTEXT.lineWidth = HOVER_STROKE_WIDTH;
                        WIRE_LAYER_RASTER_CONTEXT.stroke();
                    }
                    else
                    {
                        const START_RADIUS = (HOVERED_WIRE.SOURCE_WIDTH * 0.5) + 3;
                        const END_RADIUS = (HOVERED_WIRE.TARGET_WIDTH * 0.5) + 3;
                        const OUTLINE_START_RADIUS = START_RADIUS + 2;
                        const OUTLINE_END_RADIUS = END_RADIUS + 2;

                        WIRE_LAYER_RASTER_CONTEXT.fillStyle = "#ff2222";
                        WIRE_LAYER_RASTER_CONTEXT.beginPath();
                        WIRE_LAYER_RASTER_CONTEXT.arc(
                            FIRST_POINT.X,
                            FIRST_POINT.Y,
                            OUTLINE_START_RADIUS,
                            FIRST_POINT.TANGENT_ANGLE + (Math.PI / 2),
                            FIRST_POINT.TANGENT_ANGLE - (Math.PI / 2),
                            false
                        );
                        for (let POINT_INDEX = 1; POINT_INDEX < POINT_COUNT; POINT_INDEX++)
                        {
                            const SAMPLE_POINT = HOVERED_WIRE.CENTERLINE_POINTS[POINT_INDEX];
                            const SAMPLE_RADIUS = (OUTLINE_START_RADIUS + ((OUTLINE_END_RADIUS - OUTLINE_START_RADIUS) * SAMPLE_POINT.RATIO)) * SAMPLE_POINT.MITER_SCALE;
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(
                                SAMPLE_POINT.X - (SAMPLE_POINT.NORMAL_X * SAMPLE_RADIUS),
                                SAMPLE_POINT.Y - (SAMPLE_POINT.NORMAL_Y * SAMPLE_RADIUS)
                            );
                        }
                        WIRE_LAYER_RASTER_CONTEXT.arc(
                            LAST_POINT.X,
                            LAST_POINT.Y,
                            OUTLINE_END_RADIUS,
                            LAST_POINT.TANGENT_ANGLE - (Math.PI / 2),
                            LAST_POINT.TANGENT_ANGLE + (Math.PI / 2),
                            false
                        );
                        for (let POINT_INDEX = POINT_COUNT - 2; POINT_INDEX >= 0; POINT_INDEX--)
                        {
                            const SAMPLE_POINT = HOVERED_WIRE.CENTERLINE_POINTS[POINT_INDEX];
                            const SAMPLE_RADIUS = (OUTLINE_START_RADIUS + ((OUTLINE_END_RADIUS - OUTLINE_START_RADIUS) * SAMPLE_POINT.RATIO)) * SAMPLE_POINT.MITER_SCALE;
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(
                                SAMPLE_POINT.X + (SAMPLE_POINT.NORMAL_X * SAMPLE_RADIUS),
                                SAMPLE_POINT.Y + (SAMPLE_POINT.NORMAL_Y * SAMPLE_RADIUS)
                            );
                        }
                        WIRE_LAYER_RASTER_CONTEXT.closePath();
                        WIRE_LAYER_RASTER_CONTEXT.fill();

                        const LINEAR_GRADIENT = WIRE_LAYER_RASTER_CONTEXT.createLinearGradient(HOVERED_WIRE.START_X, HOVERED_WIRE.START_Y, HOVERED_WIRE.END_X, HOVERED_WIRE.END_Y);
                        LINEAR_GRADIENT.addColorStop(0, HOVERED_WIRE.INVERTED_SOURCE_RGBA);
                        LINEAR_GRADIENT.addColorStop(0.3, HOVERED_WIRE.INVERTED_SOURCE_RGBA);
                        LINEAR_GRADIENT.addColorStop(0.7, HOVERED_WIRE.INVERTED_TARGET_RGBA);
                        LINEAR_GRADIENT.addColorStop(1, HOVERED_WIRE.INVERTED_TARGET_RGBA);
                        WIRE_LAYER_RASTER_CONTEXT.fillStyle = LINEAR_GRADIENT;

                        WIRE_LAYER_RASTER_CONTEXT.beginPath();
                        WIRE_LAYER_RASTER_CONTEXT.arc(
                            FIRST_POINT.X,
                            FIRST_POINT.Y,
                            START_RADIUS,
                            FIRST_POINT.TANGENT_ANGLE + (Math.PI / 2),
                            FIRST_POINT.TANGENT_ANGLE - (Math.PI / 2),
                            false
                        );
                        for (let POINT_INDEX = 1; POINT_INDEX < POINT_COUNT; POINT_INDEX++)
                        {
                            const SAMPLE_POINT = HOVERED_WIRE.CENTERLINE_POINTS[POINT_INDEX];
                            const SAMPLE_RADIUS = (START_RADIUS + ((END_RADIUS - START_RADIUS) * SAMPLE_POINT.RATIO)) * SAMPLE_POINT.MITER_SCALE;
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(
                                SAMPLE_POINT.X - (SAMPLE_POINT.NORMAL_X * SAMPLE_RADIUS),
                                SAMPLE_POINT.Y - (SAMPLE_POINT.NORMAL_Y * SAMPLE_RADIUS)
                            );
                        }
                        WIRE_LAYER_RASTER_CONTEXT.arc(
                            LAST_POINT.X,
                            LAST_POINT.Y,
                            END_RADIUS,
                            LAST_POINT.TANGENT_ANGLE - (Math.PI / 2),
                            LAST_POINT.TANGENT_ANGLE + (Math.PI / 2),
                            false
                        );
                        for (let POINT_INDEX = POINT_COUNT - 2; POINT_INDEX >= 0; POINT_INDEX--)
                        {
                            const SAMPLE_POINT = HOVERED_WIRE.CENTERLINE_POINTS[POINT_INDEX];
                            const SAMPLE_RADIUS = (START_RADIUS + ((END_RADIUS - START_RADIUS) * SAMPLE_POINT.RATIO)) * SAMPLE_POINT.MITER_SCALE;
                            WIRE_LAYER_RASTER_CONTEXT.lineTo(
                                SAMPLE_POINT.X + (SAMPLE_POINT.NORMAL_X * SAMPLE_RADIUS),
                                SAMPLE_POINT.Y + (SAMPLE_POINT.NORMAL_Y * SAMPLE_RADIUS)
                            );
                        }
                        WIRE_LAYER_RASTER_CONTEXT.closePath();
                        WIRE_LAYER_RASTER_CONTEXT.fill();
                    }

                    if ((HOVERED_WIRE.DIRECTION === 1 || HOVERED_WIRE.DIRECTION === 3) && HOVERED_WIRE.WIRE_LENGTH > 1 && HOVERED_WIRE.OUTGOING_ARROW_VERTICES)
                    {
                        WIRE_LAYER_RASTER_CONTEXT.fillStyle = HOVERED_WIRE.INVERTED_DRAW_SOURCE_COLOUR;
                        WIRE_LAYER_RASTER_CONTEXT.beginPath();
                        WIRE_LAYER_RASTER_CONTEXT.moveTo(HOVERED_WIRE.OUTGOING_ARROW_VERTICES[0], HOVERED_WIRE.OUTGOING_ARROW_VERTICES[1]);
                        WIRE_LAYER_RASTER_CONTEXT.lineTo(HOVERED_WIRE.OUTGOING_ARROW_VERTICES[2], HOVERED_WIRE.OUTGOING_ARROW_VERTICES[3]);
                        WIRE_LAYER_RASTER_CONTEXT.lineTo(HOVERED_WIRE.OUTGOING_ARROW_VERTICES[4], HOVERED_WIRE.OUTGOING_ARROW_VERTICES[5]);
                        WIRE_LAYER_RASTER_CONTEXT.closePath();
                        WIRE_LAYER_RASTER_CONTEXT.fill();
                    }

                    if ((HOVERED_WIRE.DIRECTION === 2 || HOVERED_WIRE.DIRECTION === 3) && HOVERED_WIRE.WIRE_LENGTH > 1 && HOVERED_WIRE.INCOMING_ARROW_VERTICES)
                    {
                        WIRE_LAYER_RASTER_CONTEXT.fillStyle = HOVERED_WIRE.INVERTED_DRAW_TARGET_COLOUR;
                        WIRE_LAYER_RASTER_CONTEXT.beginPath();
                        WIRE_LAYER_RASTER_CONTEXT.moveTo(HOVERED_WIRE.INCOMING_ARROW_VERTICES[0], HOVERED_WIRE.INCOMING_ARROW_VERTICES[1]);
                        WIRE_LAYER_RASTER_CONTEXT.lineTo(HOVERED_WIRE.INCOMING_ARROW_VERTICES[2], HOVERED_WIRE.INCOMING_ARROW_VERTICES[3]);
                        WIRE_LAYER_RASTER_CONTEXT.lineTo(HOVERED_WIRE.INCOMING_ARROW_VERTICES[4], HOVERED_WIRE.INCOMING_ARROW_VERTICES[5]);
                        WIRE_LAYER_RASTER_CONTEXT.closePath();
                        WIRE_LAYER_RASTER_CONTEXT.fill();
                    }
                }

                CANVAS_INSTANCE.STATS.WIRES = [RENDERED_WIRES, CANVAS_INSTANCE.WIRES.length];

                // Mask out wire segments covered by canvas node cards using OBSTACLES_MASK
                WIRE_LAYER_RASTER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                WIRE_LAYER_RASTER_CONTEXT.globalCompositeOperation = "destination-out";
                WIRE_LAYER_RASTER_CONTEXT.globalAlpha = 1.0;
                WIRE_LAYER_RASTER_CONTEXT.drawImage(OBSTACLES_MASK, 0, 0);
                WIRE_LAYER_RASTER_CONTEXT.globalCompositeOperation = "source-over";

                // Composite anchor containers, anchors, and masked wires on top onto the visible OUTPUT_LAYER_RASTER
                OUTPUT_LAYER_RASTER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                OUTPUT_LAYER_RASTER_CONTEXT.clearRect(0, 0, OUTPUT_LAYER_RASTER.width, OUTPUT_LAYER_RASTER.height);
                OUTPUT_LAYER_RASTER_CONTEXT.globalCompositeOperation = "source-over";
                OUTPUT_LAYER_RASTER_CONTEXT.globalAlpha = 1.0;
                OUTPUT_LAYER_RASTER_CONTEXT.drawImage(ANCHOR_CONTAINER_LAYER_RASTER, 0, 0);
                OUTPUT_LAYER_RASTER_CONTEXT.drawImage(ANCHOR_LAYER_RASTER, 0, 0);
                OUTPUT_LAYER_RASTER_CONTEXT.drawImage(WIRE_LAYER_RASTER, 0, 0);
            }

            // Render 1:1 CSS-pixel anchor and wire hit-testing index layers when flagged
            if (CANVAS_INSTANCE.REDRAW_INDEX_LAYERS)
            {
                const OUTPUT_ANCHOR_INDEX_LAYER = CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_ANCHOR_INDEX_LAYER;
                const OUTPUT_WIRE_INDEX_LAYER = CANVAS_INSTANCE.MASTER_LAYERS.OUTPUT_WIRE_INDEX_LAYER;
                const OBSTACLES_MASK = CANVAS_INSTANCE.MASTER_LAYERS.OBSTACLES_MASK;

                const OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT = OUTPUT_ANCHOR_INDEX_LAYER.getContext("2d", { willReadFrequently: true });
                const OUTPUT_WIRE_INDEX_LAYER_CONTEXT = OUTPUT_WIRE_INDEX_LAYER.getContext("2d", { willReadFrequently: true });

                // Stamp encoded anchor indices onto OUTPUT_ANCHOR_INDEX_LAYER (0x3779B1 is the 24-bit modular inverse of 0x8B2F51)
                OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.clearRect(0, 0, OUTPUT_ANCHOR_INDEX_LAYER.width, OUTPUT_ANCHOR_INDEX_LAYER.height);
                OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.setTransform(CANVAS_SCALE, 0, 0, CANVAS_SCALE, OFFSET_X, OFFSET_Y);
                OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.globalCompositeOperation = "source-over";
                OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.globalAlpha = 1.0;

                for (let ANCHOR_INDEX = 0; ANCHOR_INDEX < CANVAS_INSTANCE.ANCHORS.length; ANCHOR_INDEX++)
                {
                    const ANCHOR_ENTRY = CANVAS_INSTANCE.ANCHORS[ANCHOR_INDEX];
                    if (ANCHOR_ENTRY.CULLED)
                    {
                        continue;
                    }

                    const ANCHOR_COLOUR_INTEGER = Math.imul(ANCHOR_INDEX + 1, 0x3779B1) & 0xFFFFFF;
                    const ANCHOR_RED = (ANCHOR_COLOUR_INTEGER >> 16) & 0xFF;
                    const ANCHOR_GREEN = (ANCHOR_COLOUR_INTEGER >> 8) & 0xFF;
                    const ANCHOR_BLUE = ANCHOR_COLOUR_INTEGER & 0xFF;

                    OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.fillStyle = `rgb(${ANCHOR_RED}, ${ANCHOR_GREEN}, ${ANCHOR_BLUE})`;
                    OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.beginPath();
                    OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.arc(
                        ANCHOR_ENTRY.WORLD_X,
                        ANCHOR_ENTRY.WORLD_Y,
                        ANCHOR_ENTRY.ANCHOR_SIZE / 2,
                        0,
                        Math.PI * 2
                    );
                    OUTPUT_ANCHOR_INDEX_LAYER_CONTEXT.fill();
                }

                // Stamp encoded wire indices onto OUTPUT_WIRE_INDEX_LAYER
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.clearRect(0, 0, OUTPUT_WIRE_INDEX_LAYER.width, OUTPUT_WIRE_INDEX_LAYER.height);
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.setTransform(CANVAS_SCALE, 0, 0, CANVAS_SCALE, OFFSET_X, OFFSET_Y);
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.globalCompositeOperation = "source-over";
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.globalAlpha = 1.0;
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.lineCap = "round";
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.lineJoin = "round";

                for (let WIRE_INDEX = 0; WIRE_INDEX < CANVAS_INSTANCE.WIRES.length; WIRE_INDEX++)
                {
                    const WIRE = CANVAS_INSTANCE.WIRES[WIRE_INDEX];
                    if (!WIRE.CENTERLINE_POINTS || WIRE.CENTERLINE_POINTS.length < 2)
                    {
                        continue;
                    }

                    if
                    (
                        VIEWPORT_BOUNDING_BOX &&
                        (
                            WIRE.MAXIMUM_X < VIEWPORT_BOUNDING_BOX.minX ||
                            WIRE.MINIMUM_X > VIEWPORT_BOUNDING_BOX.maxX ||
                            WIRE.MAXIMUM_Y < VIEWPORT_BOUNDING_BOX.minY ||
                            WIRE.MINIMUM_Y > VIEWPORT_BOUNDING_BOX.maxY
                        )
                    )
                    {
                        continue;
                    }

                    let WIRE_INDEX_STROKE_WIDTH = 3;
                    if (WIRE.SOURCE_WIDTH !== undefined && WIRE.SOURCE_WIDTH > WIRE_INDEX_STROKE_WIDTH)
                    {
                        WIRE_INDEX_STROKE_WIDTH = WIRE.SOURCE_WIDTH;
                    }
                    if (WIRE.TARGET_WIDTH !== undefined && WIRE.TARGET_WIDTH > WIRE_INDEX_STROKE_WIDTH)
                    {
                        WIRE_INDEX_STROKE_WIDTH = WIRE.TARGET_WIDTH;
                    }
                    if (CANVAS_SCALE > 0 && (8 / CANVAS_SCALE) > WIRE_INDEX_STROKE_WIDTH)
                    {
                        WIRE_INDEX_STROKE_WIDTH = 8 / CANVAS_SCALE;
                    }

                    const WIRE_COLOUR_INTEGER = Math.imul(WIRE_INDEX + 1, 0x3779B1) & 0xFFFFFF;
                    const WIRE_RED = (WIRE_COLOUR_INTEGER >> 16) & 0xFF;
                    const WIRE_GREEN = (WIRE_COLOUR_INTEGER >> 8) & 0xFF;
                    const WIRE_BLUE = WIRE_COLOUR_INTEGER & 0xFF;

                    OUTPUT_WIRE_INDEX_LAYER_CONTEXT.strokeStyle = `rgb(${WIRE_RED}, ${WIRE_GREEN}, ${WIRE_BLUE})`;
                    OUTPUT_WIRE_INDEX_LAYER_CONTEXT.lineWidth = WIRE_INDEX_STROKE_WIDTH;
                    OUTPUT_WIRE_INDEX_LAYER_CONTEXT.beginPath();
                    OUTPUT_WIRE_INDEX_LAYER_CONTEXT.moveTo(
                        WIRE.CENTERLINE_POINTS[0].X,
                        WIRE.CENTERLINE_POINTS[0].Y
                    );
                    for (let POINT_INDEX = 1; POINT_INDEX < WIRE.CENTERLINE_POINTS.length; POINT_INDEX++)
                    {
                        OUTPUT_WIRE_INDEX_LAYER_CONTEXT.lineTo(
                            WIRE.CENTERLINE_POINTS[POINT_INDEX].X,
                            WIRE.CENTERLINE_POINTS[POINT_INDEX].Y
                        );
                    }
                    OUTPUT_WIRE_INDEX_LAYER_CONTEXT.stroke();
                }

                // Mask out wire hit-testing regions covered by canvas node cards
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.setTransform(1, 0, 0, 1, 0, 0);
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.globalCompositeOperation = "destination-out";
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.globalAlpha = 1.0;
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.drawImage(OBSTACLES_MASK, 0, 0, VIEW_WIDTH, VIEW_HEIGHT);
                OUTPUT_WIRE_INDEX_LAYER_CONTEXT.globalCompositeOperation = "source-over";
            }

            // --- === --- === --- === ---
            // DEBUGGING
            // Finish per-canvas frame timer and update STATS + STATS_LAYER for this canvas only
            CANVAS_INSTANCE.STATS.FRAME_TIME = performance.now() - FRAME_START_TIME;

            if (this.SETTINGS.DEBUG === true && CANVAS_INSTANCE.MASTER_LAYERS.STATS_LAYER)
            {
                // Read rendered and total containers from STATS so they stay in scope outside the REFRESH block
                let RENDERED_CONTAINERS = 0;
                let TOTAL_CONTAINERS = 0;
                if (Array.isArray(CANVAS_INSTANCE.STATS.CONTAINERS) && CANVAS_INSTANCE.STATS.CONTAINERS.length >= 2)
                {
                    RENDERED_CONTAINERS = CANVAS_INSTANCE.STATS.CONTAINERS[0];
                    TOTAL_CONTAINERS = CANVAS_INSTANCE.STATS.CONTAINERS[1];
                }

                let RENDERED_ANCHORS = 0;
                let TOTAL_ANCHORS = 0;
                if (Array.isArray(CANVAS_INSTANCE.STATS.ANCHORS) && CANVAS_INSTANCE.STATS.ANCHORS.length >= 2)
                {
                    RENDERED_ANCHORS = CANVAS_INSTANCE.STATS.ANCHORS[0];
                    TOTAL_ANCHORS = CANVAS_INSTANCE.STATS.ANCHORS[1];
                }

                // Read rendered and total wires for STATS_LAYER readout
                let RENDERED_WIRES = 0;
                let TOTAL_WIRES = 0;
                if (Array.isArray(CANVAS_INSTANCE.STATS.WIRES) && CANVAS_INSTANCE.STATS.WIRES.length >= 2)
                {
                    RENDERED_WIRES = CANVAS_INSTANCE.STATS.WIRES[0];
                    TOTAL_WIRES = CANVAS_INSTANCE.STATS.WIRES[1];
                }

                // Sum rendered and total containers + anchors + wires for ELEMENTS TOTAL readout
                const RENDERED_ELEMENTS = RENDERED_CONTAINERS + RENDERED_ANCHORS + RENDERED_WIRES;
                const TOTAL_ELEMENTS = TOTAL_CONTAINERS + TOTAL_ANCHORS + TOTAL_WIRES;

                CANVAS_INSTANCE.MASTER_LAYERS.STATS_LAYER.textContent =
                    `CONTAINERS: ${RENDERED_CONTAINERS} / ${TOTAL_CONTAINERS}\n` +
                    `ANCHORS: ${RENDERED_ANCHORS} / ${TOTAL_ANCHORS}\n` +
                    `WIRES: ${RENDERED_WIRES} / ${TOTAL_WIRES}\n` +
                    `ELEMENTS TOTAL: ${RENDERED_ELEMENTS} / ${TOTAL_ELEMENTS}\n` +
                    `FRAME TIME: ${CANVAS_INSTANCE.STATS.FRAME_TIME.toFixed(2)} ms`;
            }

        }// PER CANVAS VIEW LOOP END



        // Finish frame timer and update STATS + STATS_LAYER right before debug console output
        // Dump graph debug objects whenever any canvas view ran an update pass (or when none are open)
        if (this.SETTINGS.DEBUG) {
            let HAS_UPDATED_CANVAS = (this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS.length === 0);
            for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS)
            {
                if (
                    CANVAS_INSTANCE.RECALCULATE_GRAPH ||
                    CANVAS_INSTANCE.RECREATE_MASTER_LAYERS ||
                    CANVAS_INSTANCE.REFRESH ||
                    CANVAS_INSTANCE.REDRAW ||
                    CANVAS_INSTANCE.REDRAW_INDEX_LAYERS
                )
                {
                    HAS_UPDATED_CANVAS = true;
                    break;
                }
            }

            if (HAS_UPDATED_CANVAS)
            {
                // Print summary and full collected data for updated active canvas instances
                console.group(`[NODE LINKS DEBUG] ACTIVE CANVAS VIEWS: ${this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS.length}`);

                if (this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS.length === 0) {
                    console.log("No visible canvas views collected in CANVAS_PIPELINE.ACTIVE_VIEWS.");
                }

                for (let CANVAS_INDEX = 0; CANVAS_INDEX < this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS.length; CANVAS_INDEX++) {
                    const CANVAS_INSTANCE = this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS[CANVAS_INDEX];
                    if (
                        !CANVAS_INSTANCE.RECALCULATE_GRAPH &&
                        !CANVAS_INSTANCE.RECREATE_MASTER_LAYERS &&
                        !CANVAS_INSTANCE.REFRESH &&
                        !CANVAS_INSTANCE.REDRAW &&
                        !CANVAS_INSTANCE.REDRAW_INDEX_LAYERS
                    )
                    {
                        continue;
                    }

                    let CANVAS_FILE_PATH = "Unknown Canvas";
                    if (CANVAS_INSTANCE.VIEW && CANVAS_INSTANCE.VIEW.file && CANVAS_INSTANCE.VIEW.file.path) {
                        CANVAS_FILE_PATH = CANVAS_INSTANCE.VIEW.file.path;
                    }

                    console.group(`CANVAS INSTANCE [${CANVAS_INDEX}]: ${CANVAS_FILE_PATH}`);

                    // Include REDRAW and REDRAW_INDEX_LAYERS in STATE readout
                    console.log("STATE:",
                    {
                        RECALCULATE_GRAPH: CANVAS_INSTANCE.RECALCULATE_GRAPH,
                        RECREATE_MASTER_LAYERS: CANVAS_INSTANCE.RECREATE_MASTER_LAYERS,
                        REFRESH: CANVAS_INSTANCE.REFRESH,
                        REDRAW: CANVAS_INSTANCE.REDRAW,
                        REDRAW_INDEX_LAYERS: CANVAS_INSTANCE.REDRAW_INDEX_LAYERS,
                        TOTAL_ALL_NODES: CANVAS_INSTANCE.ALL_NODES.length,
                        TOTAL_ACTIVE_NODES: CANVAS_INSTANCE.ACTIVE_NODES.length,
                        TOTAL_ACTIVE_OBSTACLES: CANVAS_INSTANCE.ACTIVE_OBSTACLES.length,
                        TOTAL_WIRES: CANVAS_INSTANCE.WIRES.length
                    });

                    // Restore object debug logs and close both console groups so output does not nest across updates
                    console.log("STATS:", CANVAS_INSTANCE.STATS);
                    let CONSOLE_RENDERED_ELEMENTS = 0;
                    let CONSOLE_TOTAL_ELEMENTS = 0;
                    if (Array.isArray(CANVAS_INSTANCE.STATS.CONTAINERS) && CANVAS_INSTANCE.STATS.CONTAINERS.length >= 2)
                    {
                        CONSOLE_RENDERED_ELEMENTS += CANVAS_INSTANCE.STATS.CONTAINERS[0];
                        CONSOLE_TOTAL_ELEMENTS += CANVAS_INSTANCE.STATS.CONTAINERS[1];
                    }
                    if (Array.isArray(CANVAS_INSTANCE.STATS.ANCHORS) && CANVAS_INSTANCE.STATS.ANCHORS.length >= 2)
                    {
                        CONSOLE_RENDERED_ELEMENTS += CANVAS_INSTANCE.STATS.ANCHORS[0];
                        CONSOLE_TOTAL_ELEMENTS += CANVAS_INSTANCE.STATS.ANCHORS[1];
                    }
                    if (Array.isArray(CANVAS_INSTANCE.STATS.WIRES) && CANVAS_INSTANCE.STATS.WIRES.length >= 2)
                    {
                        CONSOLE_RENDERED_ELEMENTS += CANVAS_INSTANCE.STATS.WIRES[0];
                        CONSOLE_TOTAL_ELEMENTS += CANVAS_INSTANCE.STATS.WIRES[1];
                    }
                    console.log(`ELEMENTS TOTAL: ${CONSOLE_RENDERED_ELEMENTS} / ${CONSOLE_TOTAL_ELEMENTS}`);
                    if (CANVAS_INSTANCE.MASTER_LAYERS.STATS_LAYER)
                    {
                        console.log("STATS_LAYER:", CANVAS_INSTANCE.MASTER_LAYERS.STATS_LAYER.textContent);
                    }
                    console.log("MASTER_LAYERS:", CANVAS_INSTANCE.MASTER_LAYERS);

                    const ALL_NODES_SUMMARY = [];
                    for (let NODE_INDEX = 0; NODE_INDEX < CANVAS_INSTANCE.ALL_NODES.length; NODE_INDEX++) {
                        const NODE_ENTRY = CANVAS_INSTANCE.ALL_NODES[NODE_INDEX];
                        let NODE_FILE_PATH = "Non-file node";
                        if (NODE_ENTRY.NODE && NODE_ENTRY.NODE.file && NODE_ENTRY.NODE.file.path) {
                            NODE_FILE_PATH = NODE_ENTRY.NODE.file.path;
                        }
                        let NODE_ID = "";
                        if (NODE_ENTRY.NODE && NODE_ENTRY.NODE.id) {
                            NODE_ID = NODE_ENTRY.NODE.id;
                        }

                        ALL_NODES_SUMMARY.push(
                            {
                                INDEX: NODE_INDEX,
                                NODE_ID: NODE_ID,
                                FILE_PATH: NODE_FILE_PATH,
                                CULLED: NODE_ENTRY.CULLED,
                                ACTIVE: NODE_ENTRY.ACTIVE,
                                OBSTACLE: NODE_ENTRY.OBSTACLE,
                                WORLD_POSITION: NODE_ENTRY.WORLD_POSITION,
                                WORLD_SIZE: NODE_ENTRY.WORLD_SIZE,
                                PROPERTIES: NODE_ENTRY.PROPERTIES
                            });
                    }

                    console.log("ALL_NODES (SUMMARY):", ALL_NODES_SUMMARY);
                    console.log("ALL_NODES (RAW):", CANVAS_INSTANCE.ALL_NODES);
                    console.log("ACTIVE_NODES:", CANVAS_INSTANCE.ACTIVE_NODES);
                    console.log("ACTIVE_OBSTACLES:", CANVAS_INSTANCE.ACTIVE_OBSTACLES);
                    console.log("WIRES:", CANVAS_INSTANCE.WIRES);
                    console.log("CANVAS_INSTANCE (FULL):", CANVAS_INSTANCE);

                    console.groupEnd();
                }

                console.groupEnd();
            }
        }


        // Clear per-view canvas flags after debug logging so STATE reflects which flags ran
        for (const CANVAS_INSTANCE of this.RUNTIME.CANVAS_PIPELINE.ACTIVE_VIEWS) {
            CANVAS_INSTANCE.RECALCULATE_GRAPH = false;
            CANVAS_INSTANCE.RECREATE_MASTER_LAYERS = false;
            CANVAS_INSTANCE.REFRESH = false;
            CANVAS_INSTANCE.REDRAW = false;
            CANVAS_INSTANCE.REDRAW_INDEX_LAYERS = false;
        }
    } // END OF CANVAS_UPDATE
} // END OF MAIN FUNCTION



// =============================================== //
//                SETTINGS MENU                    //
// =============================================== //

// REGISTER SETTINGS TAB
// Rebuilt settings menu matching DEFAULT_SETTINGS and PROPERTY_TEMPLATE with collapsible sections and auto-expanding text areas
class NL_SETTINGS_TAB extends PluginSettingTab
{
    constructor(app, plugin)
    {
        super(app, plugin);
        this.plugin = plugin;
        // Persist top-level VISUAL collapse state across display() redraws
        this.IS_VISUAL_EXPANDED = true;
        // Debounce text saves so rapid typing does not spam disk writes and canvas rebuilds
        this.HAS_PENDING_SAVE = false;
        this.DEBOUNCED_SAVE = debounce(async () =>
        {
            this.HAS_PENDING_SAVE = false;
            await this.plugin.SAVE_SETTINGS();
        }, 1000, true);
    }

    hide()
    {
        // Restore default Obsidian settings container padding and max-width when leaving this tab
        this.containerEl.style.maxWidth = "";
        this.containerEl.style.paddingLeft = "";
        this.containerEl.style.paddingRight = "";

        if (this.HAS_PENDING_SAVE)
        {
            this.HAS_PENDING_SAVE = false;
            this.plugin.SAVE_SETTINGS();
        }
    }

   display()
    {
        const { containerEl } = this;
        containerEl.empty();

        // Expand the settings tab content container to fill available pane width
        containerEl.style.maxWidth = "none";
        containerEl.style.paddingLeft = "24px";
        containerEl.style.paddingRight = "24px";

        // TITLE PART - GENERAL INFO
        const SETTINGS_TITLE = containerEl.createEl("h2",
        {
            text: "NODE LINKS SETTINGS"
        });
        SETTINGS_TITLE.style.margin = "4px 4px 4px 4px";
        SETTINGS_TITLE.style.padding = "0px";

        const SETTINGS_DESCRIPTION = containerEl.createEl("p",
        {
            text: "Define frontmatter properties that will be added as interactive ports to .md files in active canvases. The order of the properties in the list below dictates the order they are rendered.",
            cls: "SETTINGS-MENU-DESCRIPTION"
        });
        SETTINGS_DESCRIPTION.style.margin = "4px 4px 8px 4px";
        SETTINGS_DESCRIPTION.style.padding = "0px";

        // TOP-LEVEL SETTINGS (matching DEFAULT_SETTINGS order)
        // DEBUG STATS TOGGLE
        const DEBUG_SETTING = new Setting(containerEl)
            .setName("Debug")
            .setDesc("Enabled debug mode")
            .addToggle((TOGGLE) =>
            {
                TOGGLE
                    .setValue(Boolean(this.plugin.SETTINGS.DEBUG))
                    .onChange(async (VALUE) =>
                    {
                        this.plugin.SETTINGS.DEBUG = Boolean(VALUE);
                        await this.plugin.SAVE_SETTINGS();
                    });
            });
        DEBUG_SETTING.settingEl.style.margin = "4px 4px 4px 4px";
        DEBUG_SETTING.settingEl.style.padding = "4px 4px 4px 4px";

        // COLLAPSIBLE VISUAL SETTINGS SECTION
        const VISUAL_HEADER = containerEl.createEl("div");
        VISUAL_HEADER.style.display = "flex";
        VISUAL_HEADER.style.alignItems = "center";
        VISUAL_HEADER.style.justifyContent = "space-between";
        VISUAL_HEADER.style.cursor = "pointer";
        VISUAL_HEADER.style.margin = "8px 4px 4px 4px";

        const VISUAL_TITLE = VISUAL_HEADER.createEl("h3", { text: "Visual Configuration" });
        VISUAL_TITLE.style.margin = "0px";

        let VISUAL_CHEVRON_TEXT = "▸";
        if (this.IS_VISUAL_EXPANDED)
        {
            VISUAL_CHEVRON_TEXT = "▾";
        }
        const VISUAL_CHEVRON = VISUAL_HEADER.createSpan({ text: VISUAL_CHEVRON_TEXT });
        VISUAL_CHEVRON.style.color = "var(--text-muted)";
        VISUAL_CHEVRON.style.fontSize = "var(--font-size-subheader)";

        const VISUAL_BODY = containerEl.createDiv();
        if (this.IS_VISUAL_EXPANDED)
        {
            VISUAL_BODY.style.display = "block";
        }
        else
        {
            VISUAL_BODY.style.display = "none";
        }

        VISUAL_HEADER.addEventListener("click", () =>
        {
            this.IS_VISUAL_EXPANDED = !this.IS_VISUAL_EXPANDED;
            if (this.IS_VISUAL_EXPANDED)
            {
                VISUAL_BODY.style.display = "block";
                VISUAL_CHEVRON.textContent = "▾";
            }
            else
            {
                VISUAL_BODY.style.display = "none";
                VISUAL_CHEVRON.textContent = "▸";
            }
        });

        // CANVAS NODE COLOUR PROPERTY NAME
        new Setting(VISUAL_BODY)
            .setName("Canvas Node Colour Property Name")
            .setDesc("Frontmatter property name used to sync node border colour (leave empty to disable).")
            .addText((TEXT_INPUT) =>
            {
                TEXT_INPUT.inputEl.style.width = "140px";
                TEXT_INPUT
                    .setPlaceholder("COLOUR")
                    .setValue(this.plugin.SETTINGS.VISUAL.CANVAS_NODE_COLOUR_PROPERTY_NAME || "")
                    .onChange((VALUE) =>
                    {
                        this.plugin.SETTINGS.VISUAL.CANVAS_NODE_COLOUR_PROPERTY_NAME = VALUE.trim();
                        this.HAS_PENDING_SAVE = true;
                        this.DEBOUNCED_SAVE();
                    });
            });

        // ANCHOR SEPARATION
        // Separate float sliders for X (along edge) and Y (across rows) anchor separation multipliers
        let ANCHOR_SEPARATION_X_SLIDER;
        let ANCHOR_SEPARATION_X_TEXT;
        new Setting(VISUAL_BODY)
            .setName("Anchor Separation X")
            .setDesc("Horizontal gap distance multiplier of anchor size between anchors in a row.")
            .addSlider((SLIDER) =>
            {
                ANCHOR_SEPARATION_X_SLIDER = SLIDER;
                // Use float step 0.1 so multiplier values like 1.5 can be selected smoothly
                SLIDER
                    .setLimits(0, 10, 0.1)
                    .setValue(this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.x)
                    .setDynamicTooltip()
                    .onChange(async (VALUE) =>
                    {
                        this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.x = Number(VALUE);
                        if (ANCHOR_SEPARATION_X_TEXT)
                        {
                            ANCHOR_SEPARATION_X_TEXT.setValue(String(VALUE));
                        }
                        await this.plugin.SAVE_SETTINGS();
                    });
            })
            .addText((TEXT_INPUT) =>
            {
                ANCHOR_SEPARATION_X_TEXT = TEXT_INPUT;
                TEXT_INPUT.inputEl.type = "number";
                // Allow arbitrary decimal values in the number input
                TEXT_INPUT.inputEl.step = "any";
                TEXT_INPUT.inputEl.style.width = "65px";
                TEXT_INPUT
                    .setValue(String(this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.x))
                    .onChange(async (VALUE) =>
                    {
                        const NUMBER_VALUE = Number(VALUE);
                        if (VALUE.trim() !== "" && !isNaN(NUMBER_VALUE) && NUMBER_VALUE >= 0)
                        {
                            if (NUMBER_VALUE > Number(ANCHOR_SEPARATION_X_SLIDER.sliderEl.max))
                            {
                                ANCHOR_SEPARATION_X_SLIDER.sliderEl.max = String(NUMBER_VALUE);
                            }
                            ANCHOR_SEPARATION_X_SLIDER.setValue(NUMBER_VALUE);
                            this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.x = NUMBER_VALUE;
                            await this.plugin.SAVE_SETTINGS();
                        }
                    });
            });

        let ANCHOR_SEPARATION_Y_SLIDER;
        let ANCHOR_SEPARATION_Y_TEXT;
        new Setting(VISUAL_BODY)
            .setName("Anchor Separation Y")
            .setDesc("Vertical gap distance multiplier of anchor size between anchor rows.")
            .addSlider((SLIDER) =>
            {
                ANCHOR_SEPARATION_Y_SLIDER = SLIDER;
                // Use float step 0.1 so multiplier values like 1.5 can be selected smoothly
                SLIDER
                    .setLimits(0, 10, 0.1)
                    .setValue(this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.y)
                    .setDynamicTooltip()
                    .onChange(async (VALUE) =>
                    {
                        this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.y = Number(VALUE);
                        if (ANCHOR_SEPARATION_Y_TEXT)
                        {
                            ANCHOR_SEPARATION_Y_TEXT.setValue(String(VALUE));
                        }
                        await this.plugin.SAVE_SETTINGS();
                    });
            })
            .addText((TEXT_INPUT) =>
            {
                ANCHOR_SEPARATION_Y_TEXT = TEXT_INPUT;
                TEXT_INPUT.inputEl.type = "number";
                // Allow arbitrary decimal values in the number input
                TEXT_INPUT.inputEl.step = "any";
                TEXT_INPUT.inputEl.style.width = "65px";
                TEXT_INPUT
                    .setValue(String(this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.y))
                    .onChange(async (VALUE) =>
                    {
                        const NUMBER_VALUE = Number(VALUE);
                        if (VALUE.trim() !== "" && !isNaN(NUMBER_VALUE) && NUMBER_VALUE >= 0)
                        {
                            if (NUMBER_VALUE > Number(ANCHOR_SEPARATION_Y_SLIDER.sliderEl.max))
                            {
                                ANCHOR_SEPARATION_Y_SLIDER.sliderEl.max = String(NUMBER_VALUE);
                            }
                            ANCHOR_SEPARATION_Y_SLIDER.setValue(NUMBER_VALUE);
                            this.plugin.SETTINGS.VISUAL.ANCHOR_SEPARATION.y = NUMBER_VALUE;
                            await this.plugin.SAVE_SETTINGS();
                        }
                    });
            });

        // CONTAINER PADDING

        // CONTAINER PADDING
        new Setting(VISUAL_BODY)
            .setName("Container Padding")
            .setDesc("CSS padding spacing for the anchor container (e.g., '10px 10px 10px 10px').")
            .addText((TEXT_INPUT) =>
            {
                TEXT_INPUT
                    .setPlaceholder("10px 10px 10px 10px")
                    .setValue(this.plugin.SETTINGS.VISUAL.CONTAINER_PADDING || "10px 10px 10px 10px")
                    .onChange((VALUE) =>
                    {
                        this.plugin.SETTINGS.VISUAL.CONTAINER_PADDING = VALUE.trim();
                        this.HAS_PENDING_SAVE = true;
                        this.DEBOUNCED_SAVE();
                    });
            });

        // Container Offset
        let OFFSET_SLIDER;
        let OFFSET_TEXT;
        let INITIAL_OFFSET_VALUE = 0.75;
        if (this.plugin.SETTINGS.VISUAL.CONTAINER_OFFSET !== undefined && this.plugin.SETTINGS.VISUAL.CONTAINER_OFFSET !== null)
        {
            INITIAL_OFFSET_VALUE = this.plugin.SETTINGS.VISUAL.CONTAINER_OFFSET;
        }
        const INITIAL_OFFSET_PERCENTAGE = Math.round(INITIAL_OFFSET_VALUE * 100);

        new Setting(VISUAL_BODY)
            .setName("Container Offset")
            .setDesc("Position percentage (0% to 100%) within each half of the card.")
            .addSlider((SLIDER) =>
            {
                OFFSET_SLIDER = SLIDER;
                SLIDER
                    .setLimits(0, 100, 1)
                    .setValue(INITIAL_OFFSET_PERCENTAGE)
                    .setDynamicTooltip()
                    .onChange(async (VALUE) =>
                    {
                        this.plugin.SETTINGS.VISUAL.CONTAINER_OFFSET = Number(VALUE) / 100;
                        if (OFFSET_TEXT)
                        {
                            OFFSET_TEXT.setValue(String(VALUE));
                        }
                        await this.plugin.SAVE_SETTINGS();
                    });
            })
            .addText((TEXT_INPUT) =>
            {
                OFFSET_TEXT = TEXT_INPUT;
                TEXT_INPUT.inputEl.type = "number";
                TEXT_INPUT.inputEl.style.width = "65px";
                TEXT_INPUT.setPlaceholder("%");
                TEXT_INPUT
                    .setValue(String(INITIAL_OFFSET_PERCENTAGE))
                    .onChange(async (VALUE) =>
                    {
                        const NUMBER_VALUE = Number(VALUE);
                        if (!isNaN(NUMBER_VALUE))
                        {
                            let PERCENTAGE = Math.min(100, Math.max(0, NUMBER_VALUE));
                            if (NUMBER_VALUE < 1 && NUMBER_VALUE > 0)
                            {
                                PERCENTAGE = Math.round(NUMBER_VALUE * 100);
                            }
                            OFFSET_SLIDER.setValue(PERCENTAGE);
                            this.plugin.SETTINGS.VISUAL.CONTAINER_OFFSET = PERCENTAGE / 100;
                            await this.plugin.SAVE_SETTINGS();
                        }
                    });
            });

        // WIRE STYLE
        let INITIAL_WIRE_STYLE = 0;
        if (this.plugin.SETTINGS.VISUAL.WIRE_STYLE !== undefined && this.plugin.SETTINGS.VISUAL.WIRE_STYLE !== null)
        {
            INITIAL_WIRE_STYLE = this.plugin.SETTINGS.VISUAL.WIRE_STYLE;
        }
        new Setting(VISUAL_BODY)
            .setName("Wire Style")
            .setDesc("Visual curvature format for connecting wires.")
            .addDropdown((DROPDOWN) =>
            {
                DROPDOWN
                    .addOption("0", "Straight (0)")
                    .addOption("1", "Bezier (1)")
                    .addOption("2", "Square (2)")
                    .addOption("3", "Rounded Square (3)")
                    .addOption("4", "Cubic (4)")
                    .setValue(String(INITIAL_WIRE_STYLE))
                    .onChange(async (VALUE) =>
                    {
                        this.plugin.SETTINGS.VISUAL.WIRE_STYLE = parseInt(VALUE, 10);
                        await this.plugin.SAVE_SETTINGS();
                    });
            });

        // SCHEMATIC STYLE
        // new Setting(VISUAL_BODY)
        //     .setName("Schematic Style")
        //     .setDesc("Enable schematic orthogonal wire routing.")
        //     .addToggle((TOGGLE) =>
        //     {
        //         TOGGLE
        //             .setValue(Boolean(this.plugin.SETTINGS.VISUAL.SHEMATIC_STYLE))
        //             .onChange(async (VALUE) =>
        //             {
        //                 this.plugin.SETTINGS.VISUAL.SHEMATIC_STYLE = Boolean(VALUE);
        //                 await this.plugin.SAVE_SETTINGS();
        //             });
        //     });

        // SCHEMATIC GRID
        // new Setting(VISUAL_BODY)
        //     .setName("Schematic Grid")
        //     .setDesc("Render the schematic routing grid overlay.")
        //     .addToggle((TOGGLE) =>
        //     {
        //         TOGGLE
        //             .setValue(Boolean(this.plugin.SETTINGS.VISUAL.SCHEMATIC_GRID))
        //             .onChange(async (VALUE) =>
        //             {
        //                 this.plugin.SETTINGS.VISUAL.SCHEMATIC_GRID = Boolean(VALUE);
        //                 await this.plugin.SAVE_SETTINGS();
        //             });
        //     });

        // SCHEMATIC GRID SIZE (slider + number input storing "<number>px")
        // let SCHEMATIC_GRID_SIZE_SLIDER;
        // let SCHEMATIC_GRID_SIZE_TEXT;
        // let INITIAL_GRID_SIZE = parseInt(this.plugin.SETTINGS.VISUAL.SCHEMATIC_GRID_SIZE, 10);
        // if (isNaN(INITIAL_GRID_SIZE) || INITIAL_GRID_SIZE <= 0) {
        //     INITIAL_GRID_SIZE = 16;
        // }

        // new Setting(VISUAL_BODY)
        //     .setName("Schematic Grid Size")
        //     .setDesc("Grid cell size (in pixels) for schematic routing and grid overlay.")
        //     .addSlider((SLIDER) => {
        //         SCHEMATIC_GRID_SIZE_SLIDER = SLIDER;
        //         SLIDER
        //             .setLimits(4, 128, 1)
        //             .setValue(INITIAL_GRID_SIZE)
        //             .setDynamicTooltip()
        //             .onChange(async (VALUE) => {
        //                 this.plugin.SETTINGS.VISUAL.SCHEMATIC_GRID_SIZE = `${Number(VALUE)}px`;
        //                 if (SCHEMATIC_GRID_SIZE_TEXT) {
        //                     SCHEMATIC_GRID_SIZE_TEXT.setValue(String(VALUE));
        //                 }
        //                 await this.plugin.SAVE_SETTINGS();
        //             });
        //     })
        //     .addText((TEXT_INPUT) => {
        //         SCHEMATIC_GRID_SIZE_TEXT = TEXT_INPUT;
        //         TEXT_INPUT.inputEl.type = "number";
        //         TEXT_INPUT.inputEl.style.width = "65px";
        //         TEXT_INPUT
        //             .setValue(String(INITIAL_GRID_SIZE))
        //             .onChange(async (VALUE) => {
        //                 const NUMBER_VALUE = Number(VALUE);
        //                 if (!isNaN(NUMBER_VALUE) && NUMBER_VALUE > 0) {
        //                     if (NUMBER_VALUE > Number(SCHEMATIC_GRID_SIZE_SLIDER.sliderEl.max)) {
        //                         SCHEMATIC_GRID_SIZE_SLIDER.sliderEl.max = String(NUMBER_VALUE);
        //                     }
        //                     SCHEMATIC_GRID_SIZE_SLIDER.setValue(NUMBER_VALUE);
        //                     this.plugin.SETTINGS.VISUAL.SCHEMATIC_GRID_SIZE = `${NUMBER_VALUE}px`;
        //                     await this.plugin.SAVE_SETTINGS();
        //                 }
        //             });
        //     });

        // SCHEMATIC GRID COLOUR
        // new Setting(VISUAL_BODY)
        //     .setName("Schematic Grid Colour")
        //     .setDesc("Colour used when rendering the schematic grid overlay.")
        //     .addColorPicker((COLOUR_PICKER) =>
        //     {
        //         COLOUR_PICKER
        //             .setValue(this.plugin.SETTINGS.VISUAL.SCHEMATIC_GRID_COLOUR || "#1c1c1c")
        //             .onChange(async (VALUE) =>
        //             {
        //                 this.plugin.SETTINGS.VISUAL.SCHEMATIC_GRID_COLOUR = VALUE;
        //                 await this.plugin.SAVE_SETTINGS();
        //             });
        //     });

        // SCHEMATIC GRADIENT
        // new Setting(VISUAL_BODY)
        //     .setName("Schematic Gradient")
        //     .setDesc("Render schematic gradient debug layer.")
        //     .addToggle((TOGGLE) =>
        //     {
        //         TOGGLE
        //             .setValue(Boolean(this.plugin.SETTINGS.VISUAL.SHEMATIC_GRADIENT))
        //             .onChange(async (VALUE) =>
        //             {
        //                 this.plugin.SETTINGS.VISUAL.SHEMATIC_GRADIENT = Boolean(VALUE);
        //                 await this.plugin.SAVE_SETTINGS();
        //             });
        //     });

        // Visual divider before user properties
        const SETTINGS_DIVIDER = containerEl.createEl("hr");
        SETTINGS_DIVIDER.style.margin = "16px 4px";
        SETTINGS_DIVIDER.style.border = "none";
        SETTINGS_DIVIDER.style.borderTop = "1px solid var(--background-modifier-border)";

        // USER CANVAS PROPERTIES HEADER ROW
        const USER_PROPERTIES_TOP_ROW = new Setting(containerEl)
            .setName("User Canvas Properties")
            .setDesc("Configure which frontmatter properties appear as interactive Canvas ports, their link sync rules, and their visual appearance.")
            .addButton((BUTTON) =>
            {
                BUTTON
                    .setButtonText("+ Add Property")
                    .setCta()
                    .onClick(async () =>
                    {
                        this.plugin.SETTINGS.USER_PROPERTIES.push(structuredClone(PROPERTY_TEMPLATE));
                        await this.plugin.SAVE_SETTINGS();
                        this.display();
                    });
            });
        USER_PROPERTIES_TOP_ROW.settingEl.style.margin = "4px 4px 4px 4px";
        USER_PROPERTIES_TOP_ROW.settingEl.style.padding = "4px 4px 4px 4px";

        if (this.plugin.SETTINGS.USER_PROPERTIES.length === 0)
        {
            const EMPTY_NOTICE = containerEl.createEl("div",
            {
                text: "No properties assigned yet. Use [+ Add Property] to assign properties to render in canvas.",
                cls: "SETTING_NO_PROPERTY_DESCRIPTION"
            });
            EMPTY_NOTICE.style.margin = "4px 4px 4px 4px";
            EMPTY_NOTICE.style.padding = "4px 4px 4px 4px";
            EMPTY_NOTICE.style.color = "var(--text-muted)";
        }
        else
        {

            // Render USER_PROPERTIES as draggable, collapsible cards
            this.plugin.SETTINGS.USER_PROPERTIES.forEach((USER_PROPERTY, PROPERTY_INDEX) =>
            {
                const PROPERTY_PARAMETERS = containerEl.createDiv();
                PROPERTY_PARAMETERS.style.border = "1px solid var(--background-modifier-border)";
                PROPERTY_PARAMETERS.style.borderRadius = "4px";
                PROPERTY_PARAMETERS.style.margin = "4px 4px 4px 4px";
                PROPERTY_PARAMETERS.style.backgroundColor = "var(--background-secondary)";
                PROPERTY_PARAMETERS.style.padding = "0px 8px 0px 0px";
                PROPERTY_PARAMETERS.style.transition = "border-color 0.15s ease, opacity 0.15s ease";

                // Drag and drop reordering
                PROPERTY_PARAMETERS.draggable = false;
                PROPERTY_PARAMETERS.addEventListener("dragstart", (DRAG_EVENT) =>
                {
                    DRAG_EVENT.dataTransfer.setData("text/plain", PROPERTY_INDEX.toString());
                    PROPERTY_PARAMETERS.style.opacity = "0.4";
                });

                PROPERTY_PARAMETERS.addEventListener("dragend", () =>
                {
                    PROPERTY_PARAMETERS.style.opacity = "1.0";
                    PROPERTY_PARAMETERS.draggable = false;
                });

                PROPERTY_PARAMETERS.addEventListener("dragover", (DRAG_EVENT) =>
                {
                    DRAG_EVENT.preventDefault();
                    PROPERTY_PARAMETERS.style.borderTop = "2px solid var(--interactive-accent)";
                });

                PROPERTY_PARAMETERS.addEventListener("dragleave", () =>
                {
                    PROPERTY_PARAMETERS.style.borderTop = "1px solid var(--background-modifier-border)";
                });

                PROPERTY_PARAMETERS.addEventListener("drop", async (DROP_EVENT) =>
                {
                    DROP_EVENT.preventDefault();
                    PROPERTY_PARAMETERS.style.borderTop = "1px solid var(--background-modifier-border)";

                    const FROM_INDEX = parseInt(DROP_EVENT.dataTransfer.getData("text/plain"), 10);
                    const TO_INDEX = PROPERTY_INDEX;
                    const PROPERTY_LIST = this.plugin.SETTINGS.USER_PROPERTIES;

                    if (!isNaN(FROM_INDEX) && FROM_INDEX >= 0 && FROM_INDEX < PROPERTY_LIST.length)
                    {
                        const MOVED_PROPERTY = this.plugin.SETTINGS.USER_PROPERTIES.splice(FROM_INDEX, 1)[0];
                        this.plugin.SETTINGS.USER_PROPERTIES.splice(TO_INDEX, 0, MOVED_PROPERTY);
                        await this.plugin.SAVE_SETTINGS();
                        this.display();
                    }
                });

                // User property card header
                const PROPERTY_HEADER = PROPERTY_PARAMETERS.createDiv();
                PROPERTY_HEADER.style.display = "flex";
                PROPERTY_HEADER.style.alignItems = "center";
                PROPERTY_HEADER.style.justifyContent = "space-between";
                PROPERTY_HEADER.style.padding = "4px 8px 4px 4px";
                PROPERTY_HEADER.style.cursor = "pointer";

                const TITLE_BOX = PROPERTY_HEADER.createDiv();
                TITLE_BOX.style.display = "flex";
                TITLE_BOX.style.alignItems = "center";
                TITLE_BOX.style.gap = "8px";

                const DRAG_HANDLE = TITLE_BOX.createSpan({ text: "⠿⠿" });
                DRAG_HANDLE.style.cursor = "grab";
                DRAG_HANDLE.style.fontSize = "var(--font-size-subheader)";
                DRAG_HANDLE.style.color = "var(--text-muted)";
                DRAG_HANDLE.style.userSelect = "none";

                DRAG_HANDLE.addEventListener("mousedown", () =>
                {
                    PROPERTY_PARAMETERS.draggable = true;
                });
                DRAG_HANDLE.addEventListener("mouseup", () =>
                {
                    PROPERTY_PARAMETERS.draggable = false;
                });

                const COLOUR_DOT = TITLE_BOX.createDiv();
                COLOUR_DOT.style.width = "14px";
                COLOUR_DOT.style.height = "14px";
                COLOUR_DOT.style.borderRadius = "50%";
                COLOUR_DOT.style.backgroundColor = USER_PROPERTY.COLOUR || "#ffffff";

                let CONTAINER_BADGE_TEXT = "[ - ]";
                let CONTAINER_BADGE_COLOUR = "var(--text-muted)";
                if (USER_PROPERTY.VISUAL.CONTAINER_SIDE)
                {
                    CONTAINER_BADGE_TEXT = "[ + ]";
                    CONTAINER_BADGE_COLOUR = "var(--text-accent)";
                }
                const CONTAINER_BADGE = TITLE_BOX.createSpan({ text: CONTAINER_BADGE_TEXT });
                CONTAINER_BADGE.style.fontSize = "var(--font-size-normal)";
                CONTAINER_BADGE.style.color = CONTAINER_BADGE_COLOUR;

                const TITLE_TEXT = TITLE_BOX.createEl("strong",
                {
                    text: `Property #${PROPERTY_INDEX + 1}: ${USER_PROPERTY.NAME || "Untitled"}`
                });

                const DELETE_BUTTON = PROPERTY_HEADER.createEl("button");
                DELETE_BUTTON.textContent = "✕";
                DELETE_BUTTON.style.background = "transparent";
                DELETE_BUTTON.style.border = "none";
                DELETE_BUTTON.style.cursor = "pointer";
                DELETE_BUTTON.style.color = "var(--text-muted)";
                DELETE_BUTTON.onclick = async (CLICK_EVENT) =>
                {
                    CLICK_EVENT.preventDefault();
                    CLICK_EVENT.stopPropagation();
                    this.plugin.SETTINGS.USER_PROPERTIES.splice(PROPERTY_INDEX, 1);
                    await this.plugin.SAVE_SETTINGS();
                    this.display();
                };

                // Collapsible property body
                const PROPERTY_BODY = PROPERTY_PARAMETERS.createDiv();
                PROPERTY_BODY.style.padding = "4px 4px 4px 4px";
                PROPERTY_BODY.style.margin = "4px 4px 4px 4px";

                PROPERTY_HEADER.addEventListener("click", () =>
                {
                    if (PROPERTY_BODY.style.display === "none")
                    {
                        PROPERTY_BODY.style.display = "block";
                    }
                    else
                    {
                        PROPERTY_BODY.style.display = "none";
                    }
                });

                // 1. ACTIVE (matching PROPERTY_TEMPLATE order)
                const ACTIVE_SETTING = new Setting(PROPERTY_BODY)
                    .setName("Active")
                    .setDesc("Enable or disable this property across canvases and frontmatter sync.")
                    .addToggle((TOGGLE) =>
                    {
                        TOGGLE
                            .setValue(Boolean(USER_PROPERTY.ACTIVE))
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.ACTIVE = Boolean(VALUE);
                                await this.plugin.SAVE_SETTINGS();
                            });
                    });
                ACTIVE_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                ACTIVE_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 2. FRONTMATTER SYNC ENABLED
                const FRONTMATTER_SYNC_SETTING = new Setting(PROPERTY_BODY)
                    .setName("Frontmatter Sync Enabled")
                    .setDesc("Write and remove reciprocal links in connected notes frontmatter.")
                    .addToggle((TOGGLE) =>
                    {
                        TOGGLE
                            .setValue(Boolean(USER_PROPERTY.FRONTMATTER_SYNC_ENABLED))
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.FRONTMATTER_SYNC_ENABLED = Boolean(VALUE);
                                await this.plugin.SAVE_SETTINGS();
                            });
                    });
                FRONTMATTER_SYNC_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                FRONTMATTER_SYNC_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 3. PROPERTY NAME
                const NAME_SETTING = new Setting(PROPERTY_BODY)
                    .setName("Property Name")
                    .addText((TEXT_INPUT) =>
                    {
                        TEXT_INPUT
                            .setPlaceholder("e.g., LINK, GENERAL")
                            .setValue(USER_PROPERTY.NAME || "")
                            .onChange((VALUE) =>
                            {
                                USER_PROPERTY.NAME = VALUE.trim();
                                TITLE_TEXT.textContent = `Property #${PROPERTY_INDEX + 1}: ${USER_PROPERTY.NAME || "Untitled"}`;
                                this.HAS_PENDING_SAVE = true;
                                this.DEBOUNCED_SAVE();
                            });
                    });
                NAME_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                NAME_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 4. COLOUR
                const COLOUR_SETTING = new Setting(PROPERTY_BODY)
                    .setName("Property Colour")
                    .addColorPicker((COLOUR_PICKER) =>
                    {
                        COLOUR_PICKER
                            .setValue(USER_PROPERTY.COLOUR || "#ffffff")
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.COLOUR = VALUE;
                                COLOUR_DOT.style.backgroundColor = VALUE;
                                await this.plugin.SAVE_SETTINGS();
                            });
                    });
                COLOUR_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                COLOUR_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 5. FROM (auto-expanding text area showing all comma-separated property names)
                const FROM_SETTING = new Setting(PROPERTY_BODY)
                    .setName("From (A -> This)")
                    .setDesc("FROM sets which properties are allowed to connect to THIS and sets directional arrow.")
                    .addTextArea((TEXT_AREA) =>
                    {
                        TEXT_AREA.setPlaceholder("e.g., INBOUND, DEPENDENCIES, ...");
                        TEXT_AREA.setValue((USER_PROPERTY.FROM || []).join(", "));
                        TEXT_AREA.inputEl.rows = 1;
                        TEXT_AREA.inputEl.style.width = "100%";
                        // Override default textarea min-height so empty fields stay 1 row tall
                        TEXT_AREA.inputEl.style.minHeight = "0px";
                        TEXT_AREA.inputEl.style.resize = "none";
                        TEXT_AREA.inputEl.style.overflow = "hidden";

                        // Recalculate height once layout width settles, and keep empty fields at height: auto
                        const TEXT_AREA_RESIZE_OBSERVER = new ResizeObserver(() =>
                        {
                            if (TEXT_AREA.inputEl.clientWidth <= 0)
                            {
                                return;
                            }
                            TEXT_AREA.inputEl.style.height = "auto";
                            if (TEXT_AREA.inputEl.value.length > 0)
                            {
                                TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                            }
                        });
                        TEXT_AREA_RESIZE_OBSERVER.observe(TEXT_AREA.inputEl);

                        TEXT_AREA.onChange((VALUE) =>
                        {
                            TEXT_AREA.inputEl.style.height = "auto";
                            if (VALUE.length > 0)
                            {
                                TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                            }
                            USER_PROPERTY.FROM = VALUE.split(",").map((ITEM) => ITEM.trim()).filter(Boolean);
                            this.HAS_PENDING_SAVE = true;
                            this.DEBOUNCED_SAVE();
                        });
                    });
                FROM_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                FROM_SETTING.settingEl.style.margin = "0px 8px 8px 0px";
                FROM_SETTING.controlEl.style.flex = "1 1 55%";

                // 6. TO (auto-expanding text area showing all comma-separated property names)
                const TO_SETTING = new Setting(PROPERTY_BODY)
                    .setName("To (This -> A)")
                    .setDesc("TO sets which properties THIS property is allowed to connect to, and sets directional arrow.")
                    .addTextArea((TEXT_AREA) =>
                    {
                        TEXT_AREA.setPlaceholder("e.g., OUTBOUND, USED_IN, ...");
                        TEXT_AREA.setValue((USER_PROPERTY.TO || []).join(", "));
                        TEXT_AREA.inputEl.rows = 1;
                        TEXT_AREA.inputEl.style.width = "100%";
                        // Override default textarea min-height so empty fields stay 1 row tall
                        TEXT_AREA.inputEl.style.minHeight = "0px";
                        TEXT_AREA.inputEl.style.resize = "none";
                        TEXT_AREA.inputEl.style.overflow = "hidden";

                        // Recalculate height once layout width settles, and keep empty fields at height: auto
                        const TEXT_AREA_RESIZE_OBSERVER = new ResizeObserver(() =>
                        {
                            if (TEXT_AREA.inputEl.clientWidth <= 0)
                            {
                                return;
                            }
                            TEXT_AREA.inputEl.style.height = "auto";
                            if (TEXT_AREA.inputEl.value.length > 0)
                            {
                                TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                            }
                        });
                        TEXT_AREA_RESIZE_OBSERVER.observe(TEXT_AREA.inputEl);

                        TEXT_AREA.onChange((VALUE) =>
                        {
                            TEXT_AREA.inputEl.style.height = "auto";
                            if (VALUE.length > 0)
                            {
                                TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                            }
                            USER_PROPERTY.TO = VALUE.split(",").map((ITEM) => ITEM.trim()).filter(Boolean);
                            this.HAS_PENDING_SAVE = true;
                            this.DEBOUNCED_SAVE();
                        });
                    });
                TO_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                TO_SETTING.settingEl.style.margin = "0px 8px 8px 0px";
                TO_SETTING.controlEl.style.flex = "1 1 55%";

                // 7. PER-PROPERTY COLLAPSIBLE VISUAL SUB-SECTION
                const PROPERTY_VISUAL_HEADER = PROPERTY_BODY.createDiv();
                PROPERTY_VISUAL_HEADER.style.display = "flex";
                PROPERTY_VISUAL_HEADER.style.alignItems = "center";
                PROPERTY_VISUAL_HEADER.style.justifyContent = "space-between";
                PROPERTY_VISUAL_HEADER.style.cursor = "pointer";
                PROPERTY_VISUAL_HEADER.style.padding = "4px 4px 4px 0px";
                PROPERTY_VISUAL_HEADER.style.margin = "4px 8px 4px 0px";
                PROPERTY_VISUAL_HEADER.style.borderTop = "1px solid var(--background-modifier-border)";

                const PROPERTY_VISUAL_TITLE = PROPERTY_VISUAL_HEADER.createEl("strong", { text: "Visual" });
                const PROPERTY_VISUAL_CHEVRON = PROPERTY_VISUAL_HEADER.createSpan({ text: "▾" });
                PROPERTY_VISUAL_CHEVRON.style.color = "var(--text-muted)";

                const PROPERTY_VISUAL_BODY = PROPERTY_BODY.createDiv();
                PROPERTY_VISUAL_BODY.style.display = "block";
                PROPERTY_VISUAL_BODY.style.padding = "4px 0px 0px 8px";

                PROPERTY_VISUAL_HEADER.addEventListener("click", () =>
                {
                    if (PROPERTY_VISUAL_BODY.style.display === "none")
                    {
                        PROPERTY_VISUAL_BODY.style.display = "block";
                        PROPERTY_VISUAL_CHEVRON.textContent = "▾";
                    }
                    else
                    {
                        PROPERTY_VISUAL_BODY.style.display = "none";
                        PROPERTY_VISUAL_CHEVRON.textContent = "▸";
                    }
                });

                // 7a. CONTAINER SIDE
                const CONTAINER_SIDE_SETTING = new Setting(PROPERTY_VISUAL_BODY)
                    .setName("Container Side (+ / -)")
                    .setDesc("Plus half of the edge or Minus half of the edge to render the anchor at.")
                    .addToggle((TOGGLE) =>
                    {
                        TOGGLE
                            .setValue(Boolean(USER_PROPERTY.VISUAL.CONTAINER_SIDE))
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.VISUAL.CONTAINER_SIDE = Boolean(VALUE);
                                if (VALUE)
                                {
                                    CONTAINER_BADGE.textContent = "[ + ]";
                                    CONTAINER_BADGE.style.color = "var(--text-accent)";
                                }
                                else
                                {
                                    CONTAINER_BADGE.textContent = "[ - ]";
                                    CONTAINER_BADGE.style.color = "var(--text-muted)";
                                }
                                await this.plugin.SAVE_SETTINGS();
                            });
                    });
                CONTAINER_SIDE_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                CONTAINER_SIDE_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 7b. ANCHOR SIZE
                let PROPERTY_ANCHOR_SIZE_SLIDER;
                let PROPERTY_ANCHOR_SIZE_TEXT;
                const ANCHOR_SIZE_SETTING = new Setting(PROPERTY_VISUAL_BODY)
                    .setName("Anchor Size")
                    .setDesc("Size (in pixels) for this property's interactive anchor pin.")
                    .addSlider((SLIDER) =>
                    {
                        PROPERTY_ANCHOR_SIZE_SLIDER = SLIDER;
                        SLIDER
                            .setLimits(8, 100, 1)
                            .setValue(USER_PROPERTY.VISUAL.ANCHOR_SIZE)
                            .setDynamicTooltip()
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.VISUAL.ANCHOR_SIZE = Number(VALUE);
                                if (PROPERTY_ANCHOR_SIZE_TEXT)
                                {
                                    PROPERTY_ANCHOR_SIZE_TEXT.setValue(String(VALUE));
                                }
                                await this.plugin.SAVE_SETTINGS();
                            });
                    })
                    .addText((TEXT_INPUT) =>
                    {
                        PROPERTY_ANCHOR_SIZE_TEXT = TEXT_INPUT;
                        TEXT_INPUT.inputEl.type = "number";
                        TEXT_INPUT.inputEl.style.width = "65px";
                        TEXT_INPUT
                            .setValue(String(USER_PROPERTY.VISUAL.ANCHOR_SIZE))
                            .onChange(async (VALUE) =>
                            {
                                const NUMBER_VALUE = Number(VALUE);
                                if (!isNaN(NUMBER_VALUE) && NUMBER_VALUE > 0)
                                {
                                    if (NUMBER_VALUE > Number(PROPERTY_ANCHOR_SIZE_SLIDER.sliderEl.max))
                                    {
                                        PROPERTY_ANCHOR_SIZE_SLIDER.sliderEl.max = String(NUMBER_VALUE);
                                    }
                                    PROPERTY_ANCHOR_SIZE_SLIDER.setValue(NUMBER_VALUE);
                                    USER_PROPERTY.VISUAL.ANCHOR_SIZE = NUMBER_VALUE;
                                    await this.plugin.SAVE_SETTINGS();
                                }
                            });
                    });
                ANCHOR_SIZE_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                ANCHOR_SIZE_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 7c. WIRE OPACITY
                let PROPERTY_WIRE_OPACITY_SLIDER;
                let PROPERTY_WIRE_OPACITY_TEXT;
                let INITIAL_WIRE_OPACITY = 1.0;
                if (USER_PROPERTY.VISUAL.WIRE_OPACITY !== undefined && USER_PROPERTY.VISUAL.WIRE_OPACITY !== null)
                {
                    INITIAL_WIRE_OPACITY = USER_PROPERTY.VISUAL.WIRE_OPACITY;
                }
                const INITIAL_WIRE_OPACITY_PERCENTAGE = Math.round(INITIAL_WIRE_OPACITY * 100);

                const WIRE_OPACITY_SETTING = new Setting(PROPERTY_VISUAL_BODY)
                    .setName("Wire Opacity")
                    .setDesc("Opacity percentage (0% to 100%) for this property's connecting wires.")
                    .addSlider((SLIDER) =>
                    {
                        PROPERTY_WIRE_OPACITY_SLIDER = SLIDER;
                        SLIDER
                            .setLimits(0, 100, 1)
                            .setValue(INITIAL_WIRE_OPACITY_PERCENTAGE)
                            .setDynamicTooltip()
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.VISUAL.WIRE_OPACITY = Number(VALUE) / 100;
                                if (PROPERTY_WIRE_OPACITY_TEXT)
                                {
                                    PROPERTY_WIRE_OPACITY_TEXT.setValue(String(VALUE));
                                }
                                await this.plugin.SAVE_SETTINGS();
                            });
                    })
                    .addText((TEXT_INPUT) =>
                    {
                        PROPERTY_WIRE_OPACITY_TEXT = TEXT_INPUT;
                        TEXT_INPUT.inputEl.type = "number";
                        TEXT_INPUT.inputEl.style.width = "65px";
                        TEXT_INPUT.setPlaceholder("%");
                        TEXT_INPUT
                            .setValue(String(INITIAL_WIRE_OPACITY_PERCENTAGE))
                            .onChange(async (VALUE) =>
                            {
                                const NUMBER_VALUE = Number(VALUE);
                                if (!isNaN(NUMBER_VALUE))
                                {
                                    let PERCENTAGE = Math.min(100, Math.max(0, NUMBER_VALUE));
                                    if (NUMBER_VALUE < 1 && NUMBER_VALUE > 0)
                                    {
                                        PERCENTAGE = Math.round(NUMBER_VALUE * 100);
                                    }
                                    PROPERTY_WIRE_OPACITY_SLIDER.setValue(PERCENTAGE);
                                    USER_PROPERTY.VISUAL.WIRE_OPACITY = PERCENTAGE / 100;
                                    await this.plugin.SAVE_SETTINGS();
                                }
                            });
                    });
                WIRE_OPACITY_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                WIRE_OPACITY_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 7d. WIRE WIDTH
                let PROPERTY_WIRE_WIDTH_SLIDER;
                let PROPERTY_WIRE_WIDTH_TEXT;
                const WIRE_WIDTH_SETTING = new Setting(PROPERTY_VISUAL_BODY)
                    .setName("Wire Width")
                    .setDesc("Stroke width (in pixels) for this property's connecting wires.")
                    .addSlider((SLIDER) =>
                    {
                        PROPERTY_WIRE_WIDTH_SLIDER = SLIDER;
                        SLIDER
                            .setLimits(1, 20, 1)
                            .setValue(USER_PROPERTY.VISUAL.WIRE_WIDTH)
                            .setDynamicTooltip()
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.VISUAL.WIRE_WIDTH = Number(VALUE);
                                if (PROPERTY_WIRE_WIDTH_TEXT)
                                {
                                    PROPERTY_WIRE_WIDTH_TEXT.setValue(String(VALUE));
                                }
                                await this.plugin.SAVE_SETTINGS();
                            });
                    })
                    .addText((TEXT_INPUT) =>
                    {
                        PROPERTY_WIRE_WIDTH_TEXT = TEXT_INPUT;
                        TEXT_INPUT.inputEl.type = "number";
                        TEXT_INPUT.inputEl.style.width = "65px";
                        TEXT_INPUT
                            .setValue(String(USER_PROPERTY.VISUAL.WIRE_WIDTH))
                            .onChange(async (VALUE) =>
                            {
                                const NUMBER_VALUE = Number(VALUE);
                                if (!isNaN(NUMBER_VALUE) && NUMBER_VALUE > 0)
                                {
                                    if (NUMBER_VALUE > Number(PROPERTY_WIRE_WIDTH_SLIDER.sliderEl.max))
                                    {
                                        PROPERTY_WIRE_WIDTH_SLIDER.sliderEl.max = String(NUMBER_VALUE);
                                    }
                                    PROPERTY_WIRE_WIDTH_SLIDER.setValue(NUMBER_VALUE);
                                    USER_PROPERTY.VISUAL.WIRE_WIDTH = NUMBER_VALUE;
                                    await this.plugin.SAVE_SETTINGS();
                                }
                            });
                    });
                WIRE_WIDTH_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                WIRE_WIDTH_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

                // 7e. ARROW SIZE
                let PROPERTY_ARROW_SIZE_SLIDER;
                let PROPERTY_ARROW_SIZE_TEXT;
                const ARROW_SIZE_SETTING = new Setting(PROPERTY_VISUAL_BODY)
                    .setName("Arrow Size")
                    .setDesc("Size (in pixels) for directional wire arrows.")
                    .addSlider((SLIDER) =>
                    {
                        PROPERTY_ARROW_SIZE_SLIDER = SLIDER;
                        SLIDER
                            .setLimits(4, 60, 1)
                            .setValue(USER_PROPERTY.VISUAL.ARROW_SIZE)
                            .setDynamicTooltip()
                            .onChange(async (VALUE) =>
                            {
                                USER_PROPERTY.VISUAL.ARROW_SIZE = Number(VALUE);
                                if (PROPERTY_ARROW_SIZE_TEXT)
                                {
                                    PROPERTY_ARROW_SIZE_TEXT.setValue(String(VALUE));
                                }
                                await this.plugin.SAVE_SETTINGS();
                            });
                    })
                    .addText((TEXT_INPUT) =>
                    {
                        PROPERTY_ARROW_SIZE_TEXT = TEXT_INPUT;
                        TEXT_INPUT.inputEl.type = "number";
                        TEXT_INPUT.inputEl.style.width = "65px";
                        TEXT_INPUT
                            .setValue(String(USER_PROPERTY.VISUAL.ARROW_SIZE))
                            .onChange(async (VALUE) =>
                            {
                                const NUMBER_VALUE = Number(VALUE);
                                if (!isNaN(NUMBER_VALUE) && NUMBER_VALUE > 0)
                                {
                                    if (NUMBER_VALUE > Number(PROPERTY_ARROW_SIZE_SLIDER.sliderEl.max))
                                    {
                                        PROPERTY_ARROW_SIZE_SLIDER.sliderEl.max = String(NUMBER_VALUE);
                                    }
                                    PROPERTY_ARROW_SIZE_SLIDER.setValue(NUMBER_VALUE);
                                    USER_PROPERTY.VISUAL.ARROW_SIZE = NUMBER_VALUE;
                                    await this.plugin.SAVE_SETTINGS();
                                }
                            });
                    });
                ARROW_SIZE_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
                ARROW_SIZE_SETTING.settingEl.style.margin = "0px 8px 8px 0px";
            });
        }

        // Visual divider before automated properties
        const AUTOMATED_DIVIDER = containerEl.createEl("hr");
        AUTOMATED_DIVIDER.style.margin = "16px 4px";
        AUTOMATED_DIVIDER.style.border = "none";
        AUTOMATED_DIVIDER.style.borderTop = "1px solid var(--background-modifier-border)";

        // AUTOMATED PROPERTIES HEADER ROW
        const AUTOMATED_PROPERTIES_TOP_ROW = new Setting(containerEl)
            .setName("Automated Properties")
            .setDesc("Define JavaScript expressions evaluated sequentially top-to-bottom for existing frontmatter properties on notes.")
            .addButton((BUTTON) =>
            {
                BUTTON
                    .setButtonText("+ Add Property")
                    .setCta()
                    .onClick(async () =>
                    {
                        this.plugin.SETTINGS.AUTOMATED_PROPERTIES.push(structuredClone(AUTOMATED_PROPERTY_TEMPLATE));
                        await this.plugin.SAVE_SETTINGS();
                        this.display();
                    });
            });
        AUTOMATED_PROPERTIES_TOP_ROW.settingEl.style.margin = "4px 4px 4px 4px";
        AUTOMATED_PROPERTIES_TOP_ROW.settingEl.style.padding = "4px 4px 4px 4px";

        // IGNORED FOLDERS (auto-expanding text area of comma-separated folder paths)
        const IGNORED_FOLDERS_SETTING = new Setting(containerEl)
            .setName("Ignored Folders")
            .setDesc("Comma-separated folder paths skipped by automated properties (e.g., Templates, Archive/Old).")
            .addTextArea((TEXT_AREA) =>
            {
                TEXT_AREA.setPlaceholder("e.g., Templates, Archive");
                TEXT_AREA.setValue((this.plugin.SETTINGS.IGNORED_FOLDERS || []).join(", "));
                TEXT_AREA.inputEl.rows = 1;
                TEXT_AREA.inputEl.style.width = "100%";
                TEXT_AREA.inputEl.style.minHeight = "0px";
                TEXT_AREA.inputEl.style.resize = "none";
                TEXT_AREA.inputEl.style.overflow = "hidden";

                // Recalculate height once layout width settles, and keep empty fields at height: auto
                const TEXT_AREA_RESIZE_OBSERVER = new ResizeObserver(() =>
                {
                    if (TEXT_AREA.inputEl.clientWidth <= 0)
                    {
                        return;
                    }
                    TEXT_AREA.inputEl.style.height = "auto";
                    if (TEXT_AREA.inputEl.value.length > 0)
                    {
                        TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                    }
                });
                TEXT_AREA_RESIZE_OBSERVER.observe(TEXT_AREA.inputEl);

                TEXT_AREA.onChange((VALUE) =>
                {
                    TEXT_AREA.inputEl.style.height = "auto";
                    if (VALUE.length > 0)
                    {
                        TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                    }
                    this.plugin.SETTINGS.IGNORED_FOLDERS = VALUE.split(",").map((ITEM) => ITEM.trim()).filter(Boolean);
                    this.HAS_PENDING_SAVE = true;
                    this.DEBOUNCED_SAVE();
                });
            });
        IGNORED_FOLDERS_SETTING.settingEl.style.margin = "4px 4px 8px 4px";
        IGNORED_FOLDERS_SETTING.settingEl.style.padding = "4px 4px 4px 4px";
        IGNORED_FOLDERS_SETTING.controlEl.style.flex = "1 1 55%";

        if (this.plugin.SETTINGS.AUTOMATED_PROPERTIES.length === 0)
        {
            const EMPTY_AUTOMATED_NOTICE = containerEl.createEl("div",
            {
                text: "No automated properties configured yet. Use [+ Add Property] to add a JavaScript expression rule.",
                cls: "SETTING_NO_PROPERTY_DESCRIPTION"
            });
            EMPTY_AUTOMATED_NOTICE.style.margin = "4px 4px 4px 4px";
            EMPTY_AUTOMATED_NOTICE.style.padding = "4px 4px 4px 4px";
            EMPTY_AUTOMATED_NOTICE.style.color = "var(--text-muted)";
            return;
        }

        // Render AUTOMATED_PROPERTIES as draggable, collapsible cards
        this.plugin.SETTINGS.AUTOMATED_PROPERTIES.forEach((AUTOMATED_PROPERTY, AUTOMATED_INDEX) =>
        {
            const AUTOMATED_PARAMETERS = containerEl.createDiv();
            AUTOMATED_PARAMETERS.style.border = "1px solid var(--background-modifier-border)";
            AUTOMATED_PARAMETERS.style.borderRadius = "4px";
            AUTOMATED_PARAMETERS.style.margin = "4px 4px 4px 4px";
            AUTOMATED_PARAMETERS.style.backgroundColor = "var(--background-secondary)";
            AUTOMATED_PARAMETERS.style.padding = "0px 8px 0px 0px";
            AUTOMATED_PARAMETERS.style.transition = "border-color 0.15s ease, opacity 0.15s ease";

            // Drag and drop reordering
            AUTOMATED_PARAMETERS.draggable = false;
            AUTOMATED_PARAMETERS.addEventListener("dragstart", (DRAG_EVENT) =>
            {
                DRAG_EVENT.dataTransfer.setData("text/plain", `AUTOMATED:${AUTOMATED_INDEX}`);
                AUTOMATED_PARAMETERS.style.opacity = "0.4";
            });

            AUTOMATED_PARAMETERS.addEventListener("dragend", () =>
            {
                AUTOMATED_PARAMETERS.style.opacity = "1.0";
                AUTOMATED_PARAMETERS.draggable = false;
            });

            AUTOMATED_PARAMETERS.addEventListener("dragover", (DRAG_EVENT) =>
            {
                DRAG_EVENT.preventDefault();
                AUTOMATED_PARAMETERS.style.borderTop = "2px solid var(--interactive-accent)";
            });

            AUTOMATED_PARAMETERS.addEventListener("dragleave", () =>
            {
                AUTOMATED_PARAMETERS.style.borderTop = "1px solid var(--background-modifier-border)";
            });

            AUTOMATED_PARAMETERS.addEventListener("drop", async (DROP_EVENT) =>
            {
                DROP_EVENT.preventDefault();
                AUTOMATED_PARAMETERS.style.borderTop = "1px solid var(--background-modifier-border)";

                const DRAG_PAYLOAD = DROP_EVENT.dataTransfer.getData("text/plain");
                if (!DRAG_PAYLOAD.startsWith("AUTOMATED:"))
                {
                    return;
                }

                const FROM_INDEX = parseInt(DRAG_PAYLOAD.slice("AUTOMATED:".length), 10);
                const TO_INDEX = AUTOMATED_INDEX;
                const AUTOMATED_LIST = this.plugin.SETTINGS.AUTOMATED_PROPERTIES;

                if (!isNaN(FROM_INDEX) && FROM_INDEX >= 0 && FROM_INDEX < AUTOMATED_LIST.length)
                {
                    const MOVED_PROPERTY = this.plugin.SETTINGS.AUTOMATED_PROPERTIES.splice(FROM_INDEX, 1)[0];
                    this.plugin.SETTINGS.AUTOMATED_PROPERTIES.splice(TO_INDEX, 0, MOVED_PROPERTY);
                    await this.plugin.SAVE_SETTINGS();
                    this.display();
                }
            });

            // Automated property card header
            const AUTOMATED_HEADER = AUTOMATED_PARAMETERS.createDiv();
            AUTOMATED_HEADER.style.display = "flex";
            AUTOMATED_HEADER.style.alignItems = "center";
            AUTOMATED_HEADER.style.justifyContent = "space-between";
            AUTOMATED_HEADER.style.padding = "4px 8px 4px 4px";
            AUTOMATED_HEADER.style.cursor = "pointer";

            const TITLE_BOX = AUTOMATED_HEADER.createDiv();
            TITLE_BOX.style.display = "flex";
            TITLE_BOX.style.alignItems = "center";
            TITLE_BOX.style.gap = "8px";

            const DRAG_HANDLE = TITLE_BOX.createSpan({ text: "⠿⠿" });
            DRAG_HANDLE.style.cursor = "grab";
            DRAG_HANDLE.style.fontSize = "var(--font-size-subheader)";
            DRAG_HANDLE.style.color = "var(--text-muted)";
            DRAG_HANDLE.style.userSelect = "none";

            DRAG_HANDLE.addEventListener("mousedown", () =>
            {
                AUTOMATED_PARAMETERS.draggable = true;
            });
            DRAG_HANDLE.addEventListener("mouseup", () =>
            {
                AUTOMATED_PARAMETERS.draggable = false;
            });

            const STATUS_BADGE = TITLE_BOX.createSpan();
            if (AUTOMATED_PROPERTY.ACTIVE)
            {
                STATUS_BADGE.textContent = "[ ON ]";
                STATUS_BADGE.style.color = "var(--text-accent)";
            }
            else
            {
                STATUS_BADGE.textContent = "[ OFF ]";
                STATUS_BADGE.style.color = "var(--text-muted)";
            }

            const TITLE_TEXT = TITLE_BOX.createEl("strong",
            {
                text: `Automated Property #${AUTOMATED_INDEX + 1}: ${AUTOMATED_PROPERTY.NAME || "Untitled"}`
            });

            const DELETE_BUTTON = AUTOMATED_HEADER.createEl("button");
            DELETE_BUTTON.textContent = "✕";
            DELETE_BUTTON.style.background = "transparent";
            DELETE_BUTTON.style.border = "none";
            DELETE_BUTTON.style.cursor = "pointer";
            DELETE_BUTTON.style.color = "var(--text-muted)";
            DELETE_BUTTON.onclick = async (CLICK_EVENT) =>
            {
                CLICK_EVENT.preventDefault();
                CLICK_EVENT.stopPropagation();
                this.plugin.SETTINGS.AUTOMATED_PROPERTIES.splice(AUTOMATED_INDEX, 1);
                await this.plugin.SAVE_SETTINGS();
                this.display();
            };

            // Collapsible automated property body
            const AUTOMATED_BODY = AUTOMATED_PARAMETERS.createDiv();
            AUTOMATED_BODY.style.padding = "4px 4px 4px 4px";
            AUTOMATED_BODY.style.margin = "4px 4px 4px 4px";

            AUTOMATED_HEADER.addEventListener("click", () =>
            {
                if (AUTOMATED_BODY.style.display === "none")
                {
                    AUTOMATED_BODY.style.display = "block";
                }
                else
                {
                    AUTOMATED_BODY.style.display = "none";
                }
            });

            // 1. ACTIVE
            const ACTIVE_SETTING = new Setting(AUTOMATED_BODY)
                .setName("Active")
                .setDesc("Enable or disable automated evaluation for this property.")
                .addToggle((TOGGLE) =>
                {
                    TOGGLE
                        .setValue(Boolean(AUTOMATED_PROPERTY.ACTIVE))
                        .onChange(async (VALUE) =>
                        {
                            AUTOMATED_PROPERTY.ACTIVE = Boolean(VALUE);
                            if (AUTOMATED_PROPERTY.ACTIVE)
                            {
                                STATUS_BADGE.textContent = "[ ON ]";
                                STATUS_BADGE.style.color = "var(--text-accent)";
                            }
                            else
                            {
                                STATUS_BADGE.textContent = "[ OFF ]";
                                STATUS_BADGE.style.color = "var(--text-muted)";
                            }
                            await this.plugin.SAVE_SETTINGS();
                        });
                });
            ACTIVE_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
            ACTIVE_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

            // 2. PROPERTY NAME
            const NAME_SETTING = new Setting(AUTOMATED_BODY)
                .setName("Property Name")
                .addText((TEXT_INPUT) =>
                {
                    TEXT_INPUT
                        .setPlaceholder("e.g., ID, CREATION_DATE, IDENTIFIER")
                        .setValue(AUTOMATED_PROPERTY.NAME || "")
                        .onChange((VALUE) =>
                        {
                            AUTOMATED_PROPERTY.NAME = VALUE.trim();
                            TITLE_TEXT.textContent = `Automated Property #${AUTOMATED_INDEX + 1}: ${AUTOMATED_PROPERTY.NAME || "Untitled"}`;
                            this.HAS_PENDING_SAVE = true;
                            this.DEBOUNCED_SAVE();
                        });
                });
            NAME_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
            NAME_SETTING.settingEl.style.margin = "0px 8px 8px 0px";

             const EXPRESSION_SETTING = new Setting(AUTOMATED_BODY)
                .setName("Property Expression")
                .setDesc("JavaScript function body returning the new value. Available: FILE, FRONTMATTER, CURRENT_VALUE, APP, moment.")
                .addTextArea((TEXT_AREA) =>
                {
                    TEXT_AREA.setPlaceholder("return `${FRONTMATTER.LAST_EDIT_DATE}_${FILE.basename}`;");
                    TEXT_AREA.setValue(AUTOMATED_PROPERTY.EXPRESSION || "");
                    TEXT_AREA.inputEl.rows = 4;
                    TEXT_AREA.inputEl.style.width = "100%";
                    TEXT_AREA.inputEl.style.minHeight = "0px";
                    TEXT_AREA.inputEl.style.resize = "none";
                    TEXT_AREA.inputEl.style.overflow = "hidden";
                    TEXT_AREA.inputEl.style.fontFamily = "var(--font-monospace)";
                    TEXT_AREA.inputEl.style.whiteSpace = "pre-wrap";
                    TEXT_AREA.inputEl.style.overflowWrap = "normal";

                    // Recalculate height once layout width settles, and keep empty fields compact
                    const TEXT_AREA_RESIZE_OBSERVER = new ResizeObserver(() =>
                    {
                        if (TEXT_AREA.inputEl.clientWidth <= 0)
                        {
                            return;
                        }
                        TEXT_AREA.inputEl.style.height = "auto";
                        if (TEXT_AREA.inputEl.value.length > 0)
                        {
                            TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                        }
                    });
                    TEXT_AREA_RESIZE_OBSERVER.observe(TEXT_AREA.inputEl);

                    TEXT_AREA.onChange((VALUE) =>
                    {
                        TEXT_AREA.inputEl.style.height = "auto";
                        if (VALUE.length > 0)
                        {
                            TEXT_AREA.inputEl.style.height = `${TEXT_AREA.inputEl.scrollHeight}px`;
                        }
                        AUTOMATED_PROPERTY.EXPRESSION = VALUE;
                        this.HAS_PENDING_SAVE = true;
                        this.DEBOUNCED_SAVE();
                    });
                });
            // Stack Property Expression vertically so the code editor spans full width beneath the description
            EXPRESSION_SETTING.settingEl.style.flexDirection = "column";
            EXPRESSION_SETTING.settingEl.style.alignItems = "stretch";
            EXPRESSION_SETTING.settingEl.style.padding = "0px 4px 4px 0px";
            EXPRESSION_SETTING.settingEl.style.margin = "0px 8px 8px 0px";
            EXPRESSION_SETTING.infoEl.style.width = "100%";
            EXPRESSION_SETTING.infoEl.style.marginRight = "0px";
            EXPRESSION_SETTING.infoEl.style.marginBottom = "8px";
            EXPRESSION_SETTING.controlEl.style.width = "100%";
            EXPRESSION_SETTING.controlEl.style.flex = "1 1 100%";
            EXPRESSION_SETTING.controlEl.style.justifyContent = "stretch";
        });
    }
}