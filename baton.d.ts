// Types of the globals that a Baton code extension can use (baton, console, timers, fetch and so on). api 1.
//
// This file is only used by your editor for autocomplete and checks. It never runs. Don't change it.
// - There is only standard JavaScript (ES2023) and what is written here. No DOM, Node.js, FormData, Blob, import or require.
// - Files, Git, the edit history, the open file, web requests, sockets and passwords need a permission in extension.json that the user allows.
// - Baton stops your extension if it computes for more than 2 seconds at once or uses more than 64 MB of memory.
// - It also stops it if log entries and requests (storage, notices, refresh and so on) add up to more than 1,000 per second.
// - Data sent or received at once (one view, one stored value and so on) can be up to 8 MB as JSON.
//
// Guide: https://github.com/Baton-IDE/Baton/blob/main/native/crates/ext/GUIDE.md

/**
 * The names of the icons that come with Baton. Any other name shows the `"blocks"` icon.
 */
type IconName =
  | "a-large-small"
  | "arrow-down"
  | "arrow-down-to-line"
  | "arrow-left"
  | "arrow-left-right"
  | "arrow-right"
  | "arrow-up"
  | "arrow-up-from-line"
  | "asterisk"
  | "atom"
  | "ban"
  | "battery"
  | "battery-charging"
  | "battery-full"
  | "battery-low"
  | "battery-medium"
  | "battery-warning"
  | "bell"
  | "blocks"
  | "book-open"
  | "bot"
  | "braces"
  | "building-2"
  | "calendar"
  | "case-sensitive"
  | "chart-pie"
  | "check"
  | "chevron-down"
  | "chevron-left"
  | "chevron-right"
  | "chevron-up"
  | "chevrons-down-up"
  | "chevrons-up-down"
  | "circle-alert"
  | "circle-check"
  | "circle-user"
  | "circle-x"
  | "clock"
  | "close"
  | "cloud-download"
  | "columns-2"
  | "copy"
  | "cpu"
  | "dash"
  | "delete"
  | "download"
  | "ellipsis"
  | "ellipsis-vertical"
  | "external-link"
  | "eye"
  | "eye-off"
  | "file"
  | "file-braces"
  | "file-code-corner"
  | "file-diff"
  | "file-pen"
  | "file-plus"
  | "file-text"
  | "files"
  | "film"
  | "folder"
  | "folder-closed"
  | "folder-open"
  | "folder-plus"
  | "frame"
  | "gallery-vertical-end"
  | "git-branch"
  | "git-commit-horizontal"
  | "github"
  | "globe"
  | "hard-drive"
  | "heart"
  | "heart-off"
  | "image"
  | "inbox"
  | "info"
  | "inspector"
  | "layers"
  | "layout-dashboard"
  | "list-checks"
  | "loader"
  | "loader-circle"
  | "lock"
  | "log-in"
  | "map"
  | "maximize"
  | "memory-stick"
  | "menu"
  | "message-circle-question-mark"
  | "message-square"
  | "mic"
  | "minimize"
  | "minus"
  | "moon"
  | "network"
  | "palette"
  | "panel-bottom"
  | "panel-bottom-open"
  | "panel-left"
  | "panel-left-close"
  | "panel-left-open"
  | "panel-right"
  | "panel-right-close"
  | "panel-right-open"
  | "paperclip"
  | "pause"
  | "pencil"
  | "play"
  | "plug"
  | "plus"
  | "redo"
  | "redo-2"
  | "refresh-cw"
  | "regex"
  | "replace"
  | "replace-all"
  | "resize-corner"
  | "rotate-cw"
  | "rows-2"
  | "search"
  | "settings"
  | "settings-2"
  | "shield-check"
  | "sliders-horizontal"
  | "sort-ascending"
  | "sort-descending"
  | "square"
  | "square-terminal"
  | "star"
  | "star-fill"
  | "star-off"
  | "sun"
  | "tally-1"
  | "terminal"
  | "text-wrap"
  | "thumbs-down"
  | "thumbs-up"
  | "trash"
  | "triangle-alert"
  | "undo"
  | "undo-2"
  | "upload"
  | "user"
  | "users"
  | "whole-word"
  | "window-close"
  | "window-maximize"
  | "window-minimize"
  | "window-restore"
  | "workflow"
  | "wrench"
  | (string & {});

/**
 * The meaning of a color. Baton picks the actual color to fit the user's theme.
 * If a view uses a value that is not listed here, the whole view shows an error.
 */
type Tone = "normal" | "muted" | "accent" | "ok" | "warn" | "danger";

/** A command to run. Any command registered with `baton.commands.on` will do. */
interface Invoke {
  /** The id of a command of this extension. */
  command: string;
  /** The value the command function gets (anything that can be turned into JSON). It gets `null` without it. */
  args?: unknown;
}

/**
 * A button or a menu item. Write the `command` to run and its `args` right on the button.
 * It can't be clicked again until the command is done, and Baton shows an error notice if the command fails.
 */
interface Button extends Invoke {
  /** The name (up to 1,000 characters). Where only the icon is shown, the name appears on hover. */
  label: string;
  /**
   * The icon in the toolbar (`toolbar`) and in row buttons (`actions`). Only the icon is shown there, so always set it.
   * Menus and message views only show the name.
   */
  icon?: IconName;
  /** Shows something hard to undo, such as deleting, in red. Does not apply to icon buttons of the toolbar and `actions`. */
  danger?: boolean;
  /** If `true`, it can't be clicked. `false` by default. */
  disabled?: boolean;
  /** If `true`, this is the main button of a form. `false` by default. */
  primary?: boolean;
}

/** A file in the open folder. */
interface OpenFile {
  /** The path from the folder, with `/` between the parts. Example: `"src/main.rs"` */
  path: string;
  /** The line to go to. A whole number, counted from 1. */
  line?: number;
}

/** A tab view of this extension. */
interface OpenView {
  /** The id of a view with `"place": "tab"` in extension.json. */
  view: string;
  /**
   * Tells apart the tabs of one view (up to 256 bytes, `""` by default). If a tab with this key is open, Baton goes to it instead of opening another.
   */
  key?: string;
  /** The tab name shown until the view arrives. After that, {@link Page.title} comes first. */
  title?: string;
  /**
   * The value the view function gets (anything that can be turned into JSON). It comes back with the tab when Baton starts again.
   * A tab with more than 64 KB does not come back, so keep the content in storage and pass only the id.
   */
  params?: unknown;
}

/** What a click on a row opens: a file (`path`) or a tab of this extension (`view`). */
type Target = OpenFile | OpenView;

/** One row of a list. All its texts are shown on one line and cut off at 1,000 characters. */
interface Row {
  /**
   * An id that is unique within the view. The selection and the collapsed state follow this id when the view is drawn again,
   * so use a value that does not change, not a position number.
   */
  id: string;
  title: string;
  /** Shown faintly right after the title. */
  subtitle?: string;
  /** Shown faintly at the right end. Good for short things such as a line number or a count. */
  detail?: string;
  icon?: IconName;
  /** A file path. The icon of that file type is shown instead of `icon`. To open the file on click, set `open` too. */
  file?: string;
  /** The color of the title and icon. `"normal"` by default. */
  tone?: Tone;
  /** A description shown on hover. */
  tooltip?: string;
  /** Buttons shown at the right on hover. Up to 3; the rest are left out. */
  actions?: Button[];
  /** The right-click menu. Up to 30 items; the rest are left out. */
  menu?: Button[];
  /** Opens on click. If there is `command` too, only `open` is used. */
  open?: Target;
  /** Runs on click. */
  command?: Invoke;
  /** Rows below this one that can be collapsed. Up to 16 levels. Without `open` and `command`, a click on the row opens and closes them. */
  children?: Row[];
  /** If `true`, `children` are collapsed at first. After that, they stay as the user left them. */
  collapsed?: boolean;
}

/** A section that can be collapsed. The number of rows is shown next to its title. */
interface Section {
  /** An id that is unique within the view. The collapsed state follows this id when the view is drawn again. */
  id: string;
  title: string;
  /** If `true`, it is collapsed at first. After that, it stays as the user left it. */
  collapsed?: boolean;
  rows?: Row[];
}

/** A list. Up to 20,000 rows, counting `children` and the other lists and tables of the view; the rest are left out. */
interface ListBody {
  type: "list";
  /** Rows that are in no section. Shown above `sections`. */
  rows?: Row[];
  sections?: Section[];
}

/** A message for when there is nothing to show. Shown in the middle. */
interface MessageBody {
  type: "message";
  /** The text. Joined into one line, up to 1,000 characters. */
  text: string;
  /** The color of the text. `"normal"` by default, shown as faint text. */
  tone?: Tone;
  /** A button below the text. */
  button?: Button;
}

/** A form. Commands get the typed values in {@link CommandContext.values}. */
interface FormBody {
  type: "form";
  /** The inputs, from top to bottom. Up to 100, counting those inside a `row`; the rest are left out. */
  fields: Field[];
  /** Buttons below the inputs. Up to 6; the rest are left out. */
  buttons?: Button[];
  /** Runs on Enter in a one-line input, or on ⌘/Ctrl+Enter in any input. Nothing happens without it. */
  submit?: Invoke;
}

/** A text input. */
interface TextField {
  type: "text";
  /** The name of the value. It must not be the same as that of another input or `code` in the view. If it is, only the first one gets a value. */
  id: string;
  /** The name of the input. Up to 1,000 characters; not shown without it. */
  label?: string;
  /**
   * The text in the input. `""` by default. Up to 100,000 characters; a one-line input takes up to 1,000, joined into one line.
   * It only replaces what the user typed when it differs from what you sent before. See also {@link Page.version}.
   */
  value?: string;
  /** Text shown faintly while the input is empty. Up to 1,000 characters. */
  placeholder?: string;
  /** If `true`, the input has several lines. `false` by default. */
  multiline?: boolean;
  /** If `true`, the letters are shown as dots. `false` by default. Your extension reads the value as it is. */
  password?: boolean;
  /** If `true`, it takes only as much room as a short word needs inside a `row`. `false` by default. */
  small?: boolean;
  /** If `true`, it can't be edited. `false` by default. The value still comes in `values`. */
  disabled?: boolean;
}

/** One option of a select input. */
interface Choice {
  /** The value that comes in `values` when this is chosen. */
  value: string;
  /** The name that is shown. Up to 1,000 characters; `value` is shown without it. */
  label?: string;
}

/** An input that picks one of several options. */
interface SelectField {
  type: "select";
  /** The name of the value. It must not be the same as that of another input or `code` in the view. */
  id: string;
  /** The name of the input. Up to 1,000 characters; not shown without it. */
  label?: string;
  /** The `value` of the chosen option. The first option if it is missing or not in `options`. */
  value?: string;
  /** The options to choose from. Up to 1,000; the rest are left out. */
  options: Choice[];
  /** Runs when the user chooses another option. */
  change?: Invoke;
  /** If `true`, it takes only as much room as a short word needs inside a `row`. `false` by default. */
  small?: boolean;
  /** If `true`, nothing can be chosen. `false` by default. */
  disabled?: boolean;
}

/** An input that is on or off. */
interface CheckField {
  type: "check";
  /** The name of the value. It must not be the same as that of another input or `code` in the view. */
  id: string;
  /** The name shown next to it. Up to 1,000 characters. */
  label: string;
  /** Whether it is on. `false` by default. */
  value?: boolean;
  /** Runs when the user turns it on or off. */
  change?: Invoke;
  /** If `true`, it can't be changed. `false` by default. */
  disabled?: boolean;
}

/** Explanatory text between inputs. It has no value. */
interface NoteField {
  type: "note";
  /** Up to 1,000 characters. */
  text: string;
  /** The color of the text. `"normal"` by default. */
  tone?: Tone;
}

/** Puts inputs side by side. Where there is not enough room, they are not all kept side by side. */
interface RowField {
  type: "row";
  /** The inputs to put side by side. A `row` can't be put inside a `row`. */
  fields: Exclude<Field, RowField>[];
}

/** One entry of a form. */
type Field = TextField | SelectField | CheckField | NoteField | RowField;

/** Text with syntax colors. With an `id`, the user can edit it. */
interface CodeBody {
  type: "code";
  /**
   * The text to show. Up to 1,000,000 characters; the rest is cut off. With an `id`, it works like the `value` of an input:
   * it only replaces what the user edited when it differs from what you sent before.
   */
  text: string;
  /** The name of a language (`"rust"`) or a file extension (`"rs"`). */
  language?: string;
  /**
   * With it, the text can be edited, and commands get it under this name. It must not be the same as an input of the view. Without it or with `""`, the text is read-only.
   */
  id?: string;
  /** Text shown faintly while it is empty. Up to 1,000 characters. */
  placeholder?: string;
  /** Runs on ⌘/Ctrl+Enter. */
  submit?: Invoke;
  /** If `true`, long lines are wrapped. `false` by default. */
  wrap?: boolean;
  /** Offers completions while the user types. Only with an `id`. */
  complete?: CodeCompletion;
}

/** Which function completes a {@link CodeBody}, and when it is asked. */
interface CodeCompletion {
  /** The id you gave to {@link BatonViews.complete}. */
  id: string;
  /**
   * Baton asks when a word is started (not a number) and on Ctrl+Space (on macOS also ⌥Esc). Characters listed here ask too, such as `["."]`. Up to 20, one character each.
   */
  triggers?: string[];
}

/** One column of a table. */
interface Column {
  /** The column title. Up to 1,000 characters. */
  title: string;
  /** The width at first, in pixels. Kept between 40 and 1,000. Baton decides without it, and the user can change it. */
  width?: number;
  /** The side the text is aligned to. `"left"` by default. Numbers read better with `"right"`. */
  align?: "left" | "right";
  /** If `true`, the user can edit the cells of this column, in rows that have an `id`. Needs {@link TableBody.edit}. */
  editable?: boolean;
  /** If `true`, the user can also set a cell of this column to NULL. */
  nullable?: boolean;
}

/** One cell of a table. Text is up to 1,000 characters. `null` is shown as a faint `NULL`. An object or array is shown as JSON text. */
type Cell = string | number | boolean | null;

/** One row of a table. */
interface TableRow {
  /** A value that keeps the selection when the view is sent again. */
  id?: string;
  /** In the order of the columns. Missing cells are empty, and cells beyond the columns are left out. */
  cells: Cell[];
  /** The color of the row. `"normal"` by default. */
  tone?: Tone;
  /** The right-click menu. Up to 30 items; the rest are left out. */
  menu?: Button[];
  /** Opens on double-click or Enter. If there is `command` too, only `open` is used. */
  open?: Target;
  /** Runs on double-click or Enter. */
  command?: Invoke;
}

/** A table. Baton does the sorting, the column widths and the copying. */
interface TableBody {
  type: "table";
  /** Up to 100; the rest are left out. */
  columns: Column[];
  /** Up to 20,000, counting the other tables and lists of the view; the rest are left out. */
  rows?: TableRow[];
  /** A button below the last row. Use it to load more rows. */
  more?: Button;
  /** Text shown when there are no rows. Up to 1,000 characters. */
  empty?: string;
  /** Runs when the user changed a cell. The command finds what changed in {@link CommandContext.edit}. If it throws, the old value comes back and the error is shown. */
  edit?: Invoke;
}

/** Markdown text. */
interface MarkdownBody {
  type: "markdown";
  /** Up to 200,000 characters; the rest is cut off. Images are not loaded. */
  text: string;
}

/** Shows that something is being waited for. */
interface LoadingBody {
  type: "loading";
  /** Text shown along with it. Up to 1,000 characters. */
  text?: string;
}

/** Splits the view in two. Up to three levels; anything split deeper is not shown. */
interface SplitBody {
  type: "split";
  /** With `"down"` (the default) `second` is below `first`; with `"right"` it is to the right. */
  direction?: "down" | "right";
  first: Body;
  second: Body;
  /** The share that `first` takes at first. 0.5 by default, kept between 0.1 and 0.9. The user can change it. */
  size?: number;
}

/** The content of a view. */
type Body = ListBody | MessageBody | FormBody | CodeBody | TableBody | MarkdownBody | LoadingBody | SplitBody;

/** A notice at the top of a view. For example: why something failed. */
interface Banner {
  /** Up to 1,000 characters. */
  text: string;
  /** The color of the notice. `"normal"` by default. */
  tone?: Tone;
  /** The button of the notice. */
  button?: Button;
}

/** What a view function returns. */
interface Page {
  /** The tab name. Not used by sidebar views. */
  title?: string;
  /** Icon buttons at the top of the view. Up to 6; the rest are left out. */
  toolbar?: Button[];
  /** A notice above `body`. */
  banner?: Banner;
  /**
   * What the user typed stays when you send the view again. If you send a value here (anything that can be turned into JSON)
   * that differs from before, all inputs and `code` go back to the values you sent. Use it to empty inputs after sending.
   */
  version?: unknown;
  body: Body;
}

/** What a view function gets. */
interface ViewContext {
  /** The key given when the tab was opened. `""` in a sidebar view. */
  key: string;
  /** The params given when the tab was opened. `null` if none were given, or in a sidebar view. */
  params: any;
}

interface ToastOptions {
  /** `"ok"`, `"warn"` and `"danger"` have their own icons. All others look the same. */
  tone?: Tone;
}

interface ConfirmOptions {
  /** The title. It starts with the extension's name. */
  title: string;
  /** An explanation below the title. Up to 1,000 characters. */
  text?: string;
  /** The name of the confirm button. `"OK"` by default. */
  ok?: string;
  /** If `true`, the confirm button is red. */
  danger?: boolean;
}

interface InputOptions {
  /** The title. It starts with the extension's name. */
  title: string;
  /** The text that is in the input at first. */
  value?: string;
  /** Text shown faintly while the input is empty. */
  placeholder?: string;
}

interface OpenFileOptions {
  /** The line to go to. A whole number, counted from 1. */
  line?: number;
}

/** The open folder. */
interface BatonWorkspace {
  /** The name of the folder. The path is not given. `null` if no folder is open. */
  readonly name: string | null;
  /**
   * Called when another folder is opened or the folder is closed. Call the returned function to stop being told.
   * Baton asks the visible views again by itself, so you don't need to `refresh` here.
   */
  onChange(listener: (name: string | null) => void): () => void;
}

/** The views of this extension. A view must also be listed in `contributes.views` of extension.json. */
interface BatonViews {
  /**
   * Decides what a view shows. Called when the view is shown and on `refresh`. It has to answer within 30 seconds.
   * Register it right when the extension starts.
   */
  provide(view: string, render: (context: ViewContext) => Page | Promise<Page>): void;
  /**
   * Asks for a view again. A hidden view is asked when it is next shown. You may call it often; calls are collected into one per 0.1 seconds.
   * With `key`, only that tab is asked again; without it, all tabs of the view.
   */
  refresh(view: string, key?: string): Promise<void>;
  /**
   * Opens a tab view of this extension, or goes to its tab if it is already open. A folder must be open.
   * `views.open`, `editor.open`, `ui.confirm` and `ui.input` are limited to 15 in 30 seconds together.
   */
  open(target: OpenView): Promise<void>;
  /**
   * Offers what could be typed next in a `code` part whose `complete` has this `id`. Return everything that fits the place, not only what
   * starts with the typed word: Baton filters the list while the word goes on, without asking again. `null` offers nothing. An answer
   * that comes after the cursor went elsewhere is not shown.
   * Call the returned function to remove it.
   */
  complete(
    id: string,
    provide: (code: CompletedCode) => (string | Completion)[] | null | Promise<(string | Completion)[] | null>,
  ): () => void;
  /**
   * Called after the user closed a tab view, for example to close a connection. The second argument has what was typed into it.
   * Not called when Baton quits, when another folder is opened or when the extension isn't running. It can't keep the tab open.
   * Call the returned function to stop being told.
   */
  onClose(listener: (tab: ClosedView, context: { values: Record<string, any> }) => void): () => void;
}

/** A tab view that was closed. */
interface ClosedView {
  /** The `id` of the view. */
  view: string;
  key: string;
  params: any;
}

/** The code that is being typed into. */
interface CompletedCode {
  /** The `id` of the view. */
  view: string;
  /** The `key` of the tab. `""` in the side bar. */
  key: string;
  params: any;
  /** The `id` of the `code` part. */
  id: string;
  /** The whole text. Lines end with `\n`. */
  text: string;
  /** Where the cursor is: `text.slice(0, offset)` is what comes before it. */
  offset: number;
}

/** Something to offer. A string is the same as one with only a `label`. Up to 5,000 in one list. */
interface Completion {
  /** The name shown. What the user types is compared with it. */
  label: string;
  /** What it is, such as "table". Shown beside the label if there is no `detail`. `"text"` by default, which shows nothing. */
  kind?: "text" | "keyword" | "function" | "variable" | "value" | "type" | "schema" | "table" | "column";
  /** Shown faintly beside the label, such as the type of a column. Up to 500 characters in it and in `label`, and 20,000 in `info` and `insert`. */
  detail?: string;
  /** Markdown shown beside the list for the one that is selected. */
  info?: string;
  /** What is inserted. `label` without it. */
  insert?: string;
  /** Where the text to replace starts; it ends at the cursor. The start of the word without it. */
  from?: number;
}

/** What is selected in a `code` part. All are positions in its text of `values`: `text.slice(start, end)` is the selected text. */
interface CodeSelection {
  start: number;
  /** The same as `start` if nothing is selected. */
  end: number;
  /** Where the cursor is: `start` or `end`. */
  cursor: number;
}

/** The cell the user changed in a table. */
interface CellEdit {
  /** {@link TableRow.id} of the row that was changed. */
  row: string;
  /** Index in {@link TableBody.columns}, as sent. */
  column: number;
  /** Always text as typed, or `null`. */
  value: string | null;
  /** The value that was in the cell before. */
  old: Cell;
}

/** What a command function gets as its second argument. */
interface CommandContext {
  /**
   * The current values of the inputs and of the `code` parts with an `id` in the view that ran the command, named by `id`. `text`, `select`
   * and `code` are strings, and `check` is `true` or `false`. `{}` when run from the command palette or with {@link BatonCommands.run}.
   */
  values: Record<string, any>;
  /** The selection and the cursor in the `code` parts with an `id` in the same view, named by `id`. One that was never shown isn't there. */
  selections: Record<string, CodeSelection | undefined>;
  /** The cell the user changed. Only there for the `edit` command of a table. */
  edit?: CellEdit;
}

/** The commands of this extension. To show one in the command palette, also list it in `contributes.commands` of extension.json. */
interface BatonCommands {
  /**
   * Registers a command. It gets the `args` written on the button or row, or `null` if there are none or it was run from the command palette.
   * As the second argument it gets what was typed into the view and so on ({@link CommandContext}).
   * It has to end within 10 minutes, including the time spent waiting for dialogs. Call the returned function to remove it.
   */
  on(command: string, run: (args: any, context: CommandContext) => unknown): () => void;
  /** Runs a command that this extension registered, and gives what its function returned. */
  run(command: string, args?: unknown): Promise<any>;
}

/** Stores values by name (key). A value must be something that can be turned into JSON, and one store holds up to 5 MB in total. */
interface StorageArea {
  /** The stored value. `null` if there is none. */
  get<T = any>(key: string): Promise<T | null>;
  /** Stores a value. Fails over 5 MB, and the value stored before stays. */
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Gives all the stored names. */
  keys(): Promise<string[]>;
}

/** The storage of this extension alone. All folders see the same values. */
interface BatonStorage extends StorageArea {
  /** A separate store for each open folder. Up to 5 MB per folder. Fails when no folder is open. */
  readonly workspace: StorageArea;
}

/** Notices and dialogs. The name of the extension that shows them is always included. */
interface BatonUi {
  /** Shows a notice. One line of up to 1,000 characters. Up to 3 in 10 seconds; more are not shown and only kept in the log. */
  toast(text: string, options?: ToastOptions): Promise<void>;
  /**
   * Asks and waits. `true` if confirmed, `false` if canceled or closed. A folder must be open.
   * Up to 5 can wait for the dialog before them to close. Counted together with {@link BatonViews.open}.
   */
  confirm(options: ConfirmOptions): Promise<boolean>;
  /**
   * Asks for one line of input. `null` if canceled or closed, `""` if confirmed while empty. A folder must be open.
   * Same limits as `confirm`.
   */
  input(options: InputOptions): Promise<string | null>;
  /**
   * Opens an address in the default browser. Needs no permission; only `http` and `https` addresses. A server this extension opened opens right away;
   * for other addresses, Baton shows the address and asks every time. `true` if opened, `false` if canceled.
   */
  openUrl(url: string | URL): Promise<boolean>;
}

/** The file in front in the editor. Without its content. */
interface ActiveFile {
  /** The path from the folder, with `/` between the parts. */
  path: string;
  /** The language, decided by the file name. Example: `"rust"`, `"typescript"`. `null` for an unknown kind. */
  language: string | null;
}

interface FileListOptions {
  /** Only get files that match this pattern. Example: `"src/**"` */
  glob?: string;
  /** How many to get. 5,000 by default, 20,000 at most. */
  limit?: number;
}

interface FileSearchOptions {
  /** The text to look for. */
  query: string;
  /** If `true`, `query` is a regular expression. */
  regex?: boolean;
  /** If `true`, upper and lower case must match. */
  matchCase?: boolean;
  /** If `true`, whole words must match. */
  wholeWord?: boolean;
  /** Only search files that match this pattern. */
  glob?: string;
  /** How many to get. 200 by default, 2,000 at most. */
  limit?: number;
}

/** One line that was found. */
interface SearchHit {
  path: string;
  /** The line number, counted from 1. */
  line: number;
  /** The text of the line. Up to 500 characters. */
  text: string;
}

interface FileStat {
  /** The number of bytes. */
  size: number;
  /** When it was last changed (milliseconds since 1970). */
  modified: number;
}

/** A file being saved to a location the user chose. Only made with {@link BatonFiles.saveAs}. Call `close` when done, or `abort` to discard it. */
interface SaveFile {
  /** The file name the user chose, without the folder. */
  readonly name: string;
  /** Adds to the end, in the order of the calls. A string is UTF-8. */
  write(data: string | BufferSource): Promise<void>;
  /** Puts the finished file in its place. Until then nothing is there (or the old file is unchanged). */
  close(): Promise<void>;
  /** Throws away what was written. The old file stays. May be called several times. */
  abort(): Promise<void>;
  readonly closed: boolean;
}

/**
 * The files of the open folder. Write paths from the folder, with `/` between the parts.
 * Reading functions need the `files.read` permission and changing functions the `files.write` permission, and only the paths listed in the permission work.
 * Files that are always blocked, such as `.env*`, private keys, `.git/` and `.baton/`, don't work even with a permission.
 */
interface BatonFiles {
  /** Reads the text (UTF-8) of a file. Up to 1 MB. Needs the `files.read` permission. */
  read(path: string): Promise<string>;
  /** A list of file paths. Follows `.gitignore` and leaves out names that start with `.`. Needs the `files.read` permission. */
  list(options?: FileListOptions): Promise<string[]>;
  /** Searches for text in files. Needs the `files.read` permission. */
  search(options: FileSearchOptions): Promise<SearchHit[]>;
  /** The size of a file and when it changed. `null` if it does not exist. Needs the `files.read` permission. */
  stat(path: string): Promise<FileStat | null>;
  /** Creates a file or replaces its content. Also creates missing folders. Up to 1 MB. Needs the `files.write` permission. */
  write(path: string, text: string): Promise<void>;
  /** Renames or moves one file. Does not overwrite a file that exists. Needs the `files.write` permission. */
  rename(from: string, to: string): Promise<void>;
  /** Moves one file to the trash. Needs the `files.write` permission. */
  trash(path: string): Promise<void>;
  /** Asks the user where to save a file, with `options.name` as the suggested file name. `null` if they cancel. No permission is needed: the user picks the place each time. */
  saveAs(options: { name: string }): Promise<SaveFile | null>;
  /**
   * Called when a file of the folder changes. You are not told what changed. Call the returned function to stop being told.
   * Not called without the `files.read` permission.
   */
  onChange(listener: () => void): () => void;
}

/** A value returned by a SQLite query. Integers outside ±(2^53 - 1) are `bigint`; others are `number`. */
type SqliteValue = null | number | bigint | string | Uint8Array;

/** A value bound to a SQLite parameter. `true` and `false` become `1` and `0`. Safe integers bind as INTEGER, other numbers as REAL. */
type SqliteParam = SqliteValue | boolean | ArrayBuffer | ArrayBufferView;

/** Positional (`?`, `?1`) or named (`:a`, `@a`, `$a`, with or without the leading symbol) parameters. */
type SqliteParams = SqliteParam[] | Record<string, SqliteParam>;

/** Settings of `baton.sqlite.open`. You need either `path` or `file`. */
interface SqliteOpenOptions {
  /** The path from the open folder, with `/` between the parts. */
  path?: string;
  /** The `id` of a file the user picked with {@link BatonSqlite.pick}. */
  file?: string;
  /** If `true`, allows writing to the database. With `path` it needs both `files.read` and `files.write`, with `file` one picked with `write: true`. `false` by default. */
  write?: boolean;
  /** If `true`, creates the file when it does not exist (the parent folder must exist). Only allowed with `write: true`. `false` by default. */
  create?: boolean;
}

/** Settings of {@link SqliteDatabase.exec}. */
interface SqliteExecOptions {
  /** The longest time to run, in milliseconds. 30,000 by default, 600,000 at most. */
  timeout?: number;
  /** Cancels the running statement when aborted. */
  signal?: AbortSignal | null;
}

/** Settings of {@link SqliteDatabase.query}. */
interface SqliteQueryOptions extends SqliteExecOptions {
  /** Maximum number of rows to return. 1 to 20,000; 1,000 by default. */
  limit?: number;
}

/** One column of a {@link SqliteResult}. */
interface SqliteColumn {
  name: string;
  /** The declared type of the column, or `null` for an expression. */
  type: string | null;
}

/** The result of one SQLite statement. */
interface SqliteResult {
  columns: SqliteColumn[];
  rows: SqliteValue[][];
  /** `true` if more rows exist beyond `limit` or the 4 MB reply size cap. */
  more: boolean;
  /** The number of rows changed by this statement. */
  changes: number;
  /** The rowid of the last inserted row (`bigint` outside ±(2^53 - 1)). */
  lastInsertRowid: number | bigint;
}

/** An open SQLite database. Only made with `baton.sqlite.open`. Be sure to `close` it when you're done. */
interface SqliteDatabase {
  /** Runs exactly one SQL statement and returns its result. Trailing comments, whitespace and `;` are allowed. */
  query(sql: string, params?: SqliteParams | null, options?: SqliteQueryOptions): Promise<SqliteResult>;
  /** Runs one or more SQL statements without returning rows. */
  exec(sql: string, options?: SqliteExecOptions): Promise<void>;
  /** Closes the database, canceling any running statement. You may call it several times. */
  close(): Promise<void>;
  /** `true` if `close` was called. */
  readonly closed: boolean;
}

/** Settings of `baton.sqlite.pick`. */
interface SqlitePickOptions {
  /** If `true`, the user is asked for a file that you may change too. `false` by default. */
  write?: boolean;
  /** If `true`, the user can name a new file as well. Only allowed with `write: true`. `false` by default. */
  create?: boolean;
}

/** A database file the user picked. */
interface SqliteFile {
  /** Give it to {@link BatonSqlite.open} as `file`. It works after a restart too, so you can keep it with `baton.storage`. */
  id: string;
  /** The file name, without the folder. */
  name: string;
}

/**
 * Opens SQLite database files. For files in the open folder, reading needs the `files.read` permission, and writing needs both `files.read` and `files.write`;
 * protected files (such as `.git/`, `.baton/` and `.env*`) are refused. A file the user picked needs no permission, wherever it is.
 */
interface BatonSqlite {
  /** Opens a SQLite database file. Up to 8 databases can be open at a time; all are closed when the extension stops. */
  open(options: SqliteOpenOptions): Promise<SqliteDatabase>;
  /** Lets the user pick a database file anywhere on the computer. `null` if they cancel. Baton remembers the last 100 for each extension. */
  pick(options?: SqlitePickOptions): Promise<SqliteFile | null>;
}

interface GitStatusFile {
  path: string;
  /** Git's status letter. Example: `"M"` (modified), `"A"` (added), `"D"` (deleted), `"R"` (renamed), `"?"` (untracked), `"U"` (conflict) */
  status: string;
  /** If `true`, this is a staged change. */
  staged: boolean;
}

interface GitStatus {
  /** The name of the current branch. */
  branch: string;
  /** How many commits ahead of the remote. */
  ahead: number;
  /** How many commits behind the remote. */
  behind: number;
  files: GitStatusFile[];
}

interface GitLogOptions {
  /** How many to skip. */
  skip?: number;
  /** How many to get. 50 by default, 200 at most. */
  limit?: number;
}

interface GitCommit {
  hash: string;
  /** The hashes of the parent commits. */
  parents: string[];
  /** The first line of the commit message. */
  subject: string;
  author: string;
  /** When it was committed (milliseconds since 1970). */
  time: number;
  /** The branches and tags that point to this commit. */
  refs: string[];
}

interface GitCommitFile {
  path: string;
  /** Git's status letter. */
  status: string;
}

interface GitDiffOptions {
  /** If `true`, shows the staged change. */
  staged?: boolean;
  /** Shows the change of this commit. */
  commit?: string;
}

/** The text of one file before and after the change. `null` if the file does not exist on that side. */
interface GitDiff {
  before: string | null;
  after: string | null;
}

/** The Git log of the open folder. All of it needs the `git.read` permission. Nothing changes anything. */
interface BatonGit {
  /** The current status. `null` if this is not a Git repository. Needs the `git.read` permission. */
  status(): Promise<GitStatus | null>;
  /** The list of commits, newest first. Needs the `git.read` permission. */
  log(options?: GitLogOptions): Promise<GitCommit[]>;
  /** The files changed in a commit. Needs the `git.read` permission. */
  commitFiles(hash: string): Promise<GitCommitFile[]>;
  /** The changes of one file. Needs the `git.read` permission. */
  diff(path: string, options?: GitDiffOptions): Promise<GitDiff>;
}

interface HistoryOptions {
  /** How many to get. 50 by default, 200 at most. */
  limit?: number;
}

/** One entry of the edit history of the History tab. It does not say who made the change. */
interface HistoryEntry {
  path: string;
  /** When the file was changed (milliseconds since 1970). */
  time: number;
  kind: "added" | "modified" | "deleted";
  /** The number of lines added. `null` or missing if unknown. */
  added?: number | null;
  /** The number of lines removed. `null` or missing if unknown. */
  removed?: number | null;
}

/** The edit history of the open folder. */
interface BatonHistory {
  /** The latest entries of the edit history. Needs the `history.read` permission. */
  list(options?: HistoryOptions): Promise<HistoryEntry[]>;
}

/** A file shown in the editor. Includes what is not saved yet. */
interface DecoratedFile {
  /** The path from the folder, with `/` between the parts. */
  path: string;
  /** The language (for example `"rust"`). `null` if unknown. */
  language: string | null;
  /** The content of the file. Lines end with `\n`. */
  text: string;
  /** The number of columns of one level of indentation. */
  tabSize: number;
  /** Whether the file indents with spaces instead of tabs. */
  insertSpaces: boolean;
}

/** `"#rrggbb"`, or `"#rrggbbaa"` with transparency. */
type DecorationColor = `#${string}`;

/** A part of one line to paint. Up to 20,000 per `id` in one file. */
interface Decoration {
  /** The line number, counted from 1. */
  line: number;
  /** Where it starts in the line. Counted from 0, the same as positions in a JavaScript string. */
  start: number;
  /** Where it ends. The character at this position is not painted. */
  end: number;
  /** The color. You may set separate colors for light and dark themes. Keep it transparent so that the text stays visible. */
  color: DecorationColor | { light: DecorationColor; dark: DecorationColor };
  /** `"fill"` fills (the default), `"frame"` only draws a border. */
  style?: "fill" | "frame";
}

/** The editor. */
interface BatonEditor {
  /**
   * Opens a file of the open folder in a tab. Write the path from the folder, with `/` between the parts. Fails for a missing file or one outside the folder.
   * Counted together with {@link BatonViews.open}.
   */
  open(path: string, options?: OpenFileOptions): Promise<void>;
  /** The file in front. `null` if there is none. Needs the `editor.active` permission. */
  active(): Promise<ActiveFile | null>;
  /**
   * Called when the file in front changes. Call the returned function to stop being told.
   * Not called without the `editor.active` permission.
   */
  onChange(listener: (file: ActiveFile | null) => void): () => void;
  /**
   * Paints behind the text of the files shown in the editor. `id` is the one listed in `contributes.decorations` of extension.json.
   * Baton calls the function when a file is shown, when you pause after editing, and when you call {@link BatonEditor.refreshDecorations}.
   * The list you return replaces everything painted before under this `id`. `null` paints nothing.
   * Needs the `editor.active` permission, and a `files.read` permission that can read the file. Not called for files over 1 MB.
   * Call the returned function to remove it.
   */
  decorate(id: string, provide: (file: DecoratedFile) => Decoration[] | null | Promise<Decoration[] | null>): () => void;
  /** Paints the shown files again. Call it when a setting changes. Without `id`, all of them. */
  refreshDecorations(id?: string): Promise<void>;
}

/**
 * The settings in `contributes.settings` of extension.json. The user changes them on the extension's page.
 * After a change, Baton asks for the visible views and decorations again by itself.
 */
interface BatonSettings {
  /** The value of a setting: what the user chose, or the default. `undefined` if there is no such setting. */
  get(id: string): any;
  /** Changes a setting, as the user would. `null` goes back to the default. Fails if the value doesn't fit the setting. */
  set(id: string, value: boolean | number | string | null): Promise<void>;
  /** Called after a setting changed. Call the function you get back to stop listening. */
  onChange(listener: () => void): () => void;
}

interface SecretAskOptions {
  /** The name of the password. Used when you write something like `{{secret:name}}` in a request header. */
  name: string;
  /** The title shown in the input window. `name` is used without it. */
  title?: string;
  /**
   * The address this password can be sent to. Example: `"https://api.github.com"`.
   * Only a password with an `origin` can be put into a request header with `{{secret:name}}`.
   */
  origin?: string;
}

interface SecretSetOptions {
  /** The address this password can be sent to. Example: `"https://api.github.com"`. */
  origin?: string;
}

/**
 * Passwords protected by the operating system's key store.
 * Needs the `secrets` permission, and {@link BatonSecrets.get} needs the `secrets.read` permission.
 */
interface BatonSecrets {
  /**
   * Lets the user type a password into a window of Baton. `true` if saved, `false` if canceled.
   * The value is not given to the extension. Needs the `secrets` permission.
   */
  ask(options: SecretAskOptions): Promise<boolean>;
  /** Keeps a token or password that the extension already knows. Needs the `secrets` permission. */
  set(name: string, value: string, options?: SecretSetOptions): Promise<void>;
  /** Checks whether there is a password with that name. Needs the `secrets` permission. */
  has(name: string): Promise<boolean>;
  /** Deletes a saved password. Needs the `secrets` permission. */
  delete(name: string): Promise<void>;
  /** The names of the saved passwords. Needs the `secrets` permission. */
  keys(): Promise<string[]>;
  /** Reads the value of a saved password. `null` if there is none. Use it, with the `secrets.read` permission, only when you really need to. */
  get(name: string): Promise<string | null>;
}

/** A certificate or key file (PEM) the user picked. Baton uses it for connections; what is in it is never shown to the extension. */
interface PemFile {
  /** Give it as `{ file: id }` in {@link TlsOptions}. Works after a restart too; can be kept with `baton.storage`. */
  id: string;
  /** The file name, without the folder. */
  name: string;
}

/** TLS (encrypted connection) settings. */
interface TlsOptions {
  /** The server name to check in the certificate. By default the `host` you connected to. */
  servername?: string;
  /** With `false`, the certificate is not checked, so anyone can pretend to be the server. `true` by default. */
  verify?: boolean;
  /**
   * PEM text or `{ file: id }` from {@link BatonSocket.pickPem}.
   * Only certificates issued by this certificate authority, or a certificate exactly like one put here, are trusted. For a server with a certificate you made yourself.
   */
  ca?: string | { file: string };
  /**
   * The client's certificate, then its intermediates (PEM text or `{ file: id }` from {@link BatonSocket.pickPem}). Needs `key`.
   */
  cert?: string | { file: string };
  /**
   * The client's private key (PEM: PKCS#8, PKCS#1 or SEC1, not encrypted), as text or `{ file: id }` from {@link BatonSocket.pickPem}. May be in the same file as `cert`. Needs `cert`.
   */
  key?: string | { file: string };
  /** Application protocols (ALPN) to offer, for example `["tds/8.0"]`. Up to 8, each 1–255 bytes ASCII. */
  alpn?: string[];
}

/** Settings of {@link Socket.startTls}. */
interface StartTlsOptions extends TlsOptions {
  /** `"tds"`: the handshake is wrapped in TDS packets, as SQL Server (TDS 7.x) wants it after PRELOGIN. After it the connection is plain TLS (1.2). */
  wrap?: "tds";
}

/** Settings of `baton.socket.connect`. */
interface SocketOptions {
  /** The name or IP address of the server. */
  host: string;
  /** A whole number from 1 to 65535. */
  port: number;
  /** With `true` or settings, the connection is encrypted from the start. `false` by default. */
  tls?: boolean | TlsOptions;
  /** The longest time to wait for the connection, in milliseconds. 30,000 by default, 120,000 at most. */
  timeout?: number;
  /** For canceling while connecting. Does nothing once connected. */
  signal?: AbortSignal | null;
}

/**
 * An open connection. `baton.ipc.connect` gives one, and a {@link Socket} is this plus `startTls`.
 * Be sure to `close` it when you're done.
 */
interface IpcConnection {
  /** Gets up to 64 KB of what has arrived so far. `null` if the other side has finished sending. You can only call it once at a time. */
  read(): Promise<Uint8Array | null>;
  /** Sends in the order of the calls. A string is turned into UTF-8. Done when everything is sent. */
  write(data: string | BufferSource): Promise<void>;
  /** Finishes the `write` calls before it and says that no more will be sent. You can still receive. */
  end(): Promise<void>;
  /** Closes. A waiting `read` or `write` ends with an error. You may call it several times. */
  close(): void;
  /** `true` if `close` was called. */
  readonly closed: boolean;
  /** Reads until the end with `for await`. If you leave early (`break`, `return`, an error), the connection is closed. */
  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array>;
}

/** A socket connected to a server. Only made with `baton.socket.connect`. Be sure to `close` it when you're done. */
interface Socket extends IpcConnection {
  /** Turns a plain connection into an encrypted one. You can't call it while reading or sending. */
  startTls(options?: StartTlsOptions): Promise<void>;
}

/** Needs the `socket` permission. */
interface BatonSocket {
  /**
   * Connects to a server over TCP. The address must be listed in the `socket` permission of extension.json, or be one the user allowed.
   * Up to 16 sockets at a time, counted together with the connections of {@link BatonIpc}.
   */
  connect(options: SocketOptions): Promise<Socket>;
  /** Lets the user pick a PEM certificate or key file anywhere on the computer. `null` if they cancel. Needs the `socket` permission. */
  pickPem(): Promise<PemFile | null>;
}

/** Settings of `baton.dns.resolveSrv` and `baton.dns.resolveTxt`. */
interface DnsOptions {
  /** The longest time to wait, in milliseconds. 10,000 by default, 60,000 at most. */
  timeout?: number;
  /** Cancels the lookup when aborted. */
  signal?: AbortSignal | null;
}

/** One SRV record returned by {@link BatonDns.resolveSrv}. */
interface SrvRecord {
  /** The target host name, in lower case without a trailing dot. */
  name: string;
  port: number;
  priority: number;
  weight: number;
}

/** DNS lookups (SRV and TXT). Needs the `socket` permission. */
interface BatonDns {
  /** e.g. `resolveSrv("_mongodb._tcp.cluster0.abcde.mongodb.net")` */
  resolveSrv(name: string, options?: DnsOptions): Promise<SrvRecord[]>;
  /** Each record as its pieces, like Node.js: `join("")` them. */
  resolveTxt(name: string, options?: DnsOptions): Promise<string[][]>;
}

/** The names of the apps on this computer that Baton knows. */
type IpcApp = "discord";

/** Settings of `baton.ipc.connect`. */
interface IpcOptions {
  /** The longest time to wait for the connection, in milliseconds. 30,000 by default, 120,000 at most. */
  timeout?: number;
  /** For canceling while connecting. Does nothing once connected. */
  signal?: AbortSignal | null;
}

/** Needs the `ipc` permission. */
interface BatonIpc {
  /**
   * Connects to an app running on this computer. The app must be listed in the `ipc` permission of extension.json.
   * Baton decides where to connect. It is an error if the app is not running.
   * Up to 16 open connections at a time, counted together with sockets.
   */
  connect(app: IpcApp, options?: IpcOptions): Promise<IpcConnection>;
}

/** The folder a server shows. */
interface ServerFiles {
  /** The path of the folder from the open folder, with `/` between the parts. The whole folder is `""`. */
  dir: string;
  /**
   * A file inside `dir` that is sent instead when a missing address is opened with `GET` or `HEAD` and `text/html` in `Accept`. Example: `"index.html"`.
   */
  fallback?: string;
}

/** Settings of `baton.server.start`. You need `files`, `fetch` or both. */
interface ServerOptions {
  /** A whole number from 1024 to 65535. A free port is used without it. */
  port?: number;
  /** The folder to show. A string means `dir`. Only files that the `files.read` permission can read are sent. */
  files?: string | ServerFiles;
  /**
   * A function that answers requests. Return `null` (or `undefined`) for "not mine".
   * If it throws an error, the other side gets a 500. For `GET` and `HEAD` it is only called when there is no file.
   */
  fetch?: (request: Request) => Response | null | undefined | Promise<Response | null | undefined>;
}

/** A web server that only this computer can reach. Only made with `baton.server.start`. */
interface Server {
  /** The address without a `/` at the end, such as `"http://127.0.0.1:3000"`. */
  readonly url: string;
  readonly port: number;
  /** `true` if `close` was called. */
  readonly closed: boolean;
  /** Closes the server. You may call it several times. */
  close(): Promise<void>;
}

/** Needs the `server` permission. */
interface BatonServer {
  /**
   * Opens a web server on `127.0.0.1`. Up to 4 per extension; all are closed when the extension stops.
   * Requests from other devices and other sites are refused.
   */
  start(options: ServerOptions): Promise<Server>;
}

/** Everything Baton gives you. It can't be changed. A request that fails throws an `Error` that says why. */
interface BatonApi {
  /** The same number as `contributes.code.api` of extension.json. */
  readonly api: 1;
  /** The language Baton shows (BCP 47, for example `"ko"`). `"en"` without a language pack; it does not change while running. */
  readonly language: string;
  readonly workspace: BatonWorkspace;
  readonly views: BatonViews;
  readonly commands: BatonCommands;
  readonly storage: BatonStorage;
  readonly settings: BatonSettings;
  readonly ui: BatonUi;
  readonly editor: BatonEditor;
  readonly files: BatonFiles;
  readonly sqlite: BatonSqlite;
  readonly git: BatonGit;
  readonly history: BatonHistory;
  readonly secrets: BatonSecrets;
  readonly socket: BatonSocket;
  readonly dns: BatonDns;
  readonly server: BatonServer;
  readonly ipc: BatonIpc;
}

/** Writes to the "Log" of the extension's page. The last 200 entries are shown, each up to 4,000 characters. */
interface BatonConsole {
  log(...values: unknown[]): void;
  /** The same as `log`. */
  info(...values: unknown[]): void;
  /** The same as `log`. */
  debug(...values: unknown[]): void;
  warn(...values: unknown[]): void;
  error(...values: unknown[]): void;
}

declare const baton: BatonApi;
declare const console: BatonConsole;

/** Calls once after `delay` milliseconds. Up to 1,024 timers at once. */
declare function setTimeout<Args extends unknown[]>(run: (...args: Args) => void, delay?: number, ...args: Args): number;
declare function clearTimeout(id: number | undefined): void;
/** Calls every `delay` milliseconds. Up to 1,024 timers at once. */
declare function setInterval<Args extends unknown[]>(run: (...args: Args) => void, delay?: number, ...args: Args): number;
declare function clearInterval(id: number | undefined): void;
/** Calls as soon as the current work is done. */
declare function queueMicrotask(run: () => void): void;

/** A byte array or a view of one. */
type BufferSource = ArrayBufferView | ArrayBuffer;

/** The values you can pass to make `Headers`. */
type HeadersInit = Headers | [string, string][] | Record<string, string>;

/** The body of a request or response. There is no `FormData` or `Blob`. */
type BodyInit = string | URLSearchParams | BufferSource;

/** How redirects are handled. */
type RequestRedirect = "follow" | "error" | "manual";

/** The kind of a response. */
type ResponseType = "default" | "error";

/** An address or a request to pass to `fetch` and `Request`. */
type RequestInfo = string | URL | Request;

/** Settings for making a `Request`. */
interface RequestInit {
  /** The HTTP method. `"GET"` by default. */
  method?: string;
  /** Request headers. A password can be written like `"Bearer {{secret:name}}"`. */
  headers?: HeadersInit;
  /** The request body. Not allowed for `GET` and `HEAD`. */
  body?: BodyInit | null;
  /**
   * Whether to follow responses that send you to another address (3xx), treat them as an error (`"error"`), or get them as they are (`"manual"`). `"follow"` by default.
   */
  redirect?: RequestRedirect;
  /** The signal used to cancel the request. */
  signal?: AbortSignal | null;
}

/** Settings of `fetch`. Only `timeout` was added by Baton. */
interface FetchInit extends RequestInit {
  /** The longest time to wait, in milliseconds. 30,000 (30 seconds) by default, 120,000 (120 seconds) at most. */
  timeout?: number;
}

/** Settings for making a `Response`. */
interface ResponseInit {
  /** The status code. A whole number from 200 to 599; 200 by default. */
  status?: number;
  /** The status text. `""` by default. */
  statusText?: string;
  headers?: HeadersInit;
}

/** The `"abort"` event of an `AbortSignal`. */
interface AbortEvent {
  readonly type: "abort";
  readonly target: AbortSignal;
  readonly currentTarget: AbortSignal;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly defaultPrevented: boolean;
}

type AbortListener = ((event: AbortEvent) => void) | { handleEvent(event: AbortEvent): void };

interface AddEventListenerOptions {
  /** If `true`, it is called only once and then removed. */
  once?: boolean;
  /** The listener is removed when this signal is aborted. */
  signal?: AbortSignal;
}

/** A web standard error. Used for `AbortError`, `TimeoutError`, `InvalidCharacterError` and so on. */
declare class DOMException extends Error {
  constructor(message?: string, name?: string);
  /** The old number that goes with the error name. For example, `AbortError` is 20, `TimeoutError` is 23 and `InvalidCharacterError` is 5. */
  readonly code: number;
}

/** A signal that tells whether a task was canceled. */
declare class AbortSignal {
  private constructor();
  /** `true` if it was canceled. */
  readonly aborted: boolean;
  /** Why it was canceled. `undefined` before that. */
  readonly reason: any;
  /** The function called when it is canceled. */
  onabort: ((event: AbortEvent) => void) | null;
  /** Throws `reason` if it was already canceled. */
  throwIfAborted(): void;
  addEventListener(type: "abort", listener: AbortListener | null, options?: AddEventListenerOptions): void;
  removeEventListener(type: "abort", listener: AbortListener | null): void;
  /** Makes a signal that is already canceled. */
  static abort(reason?: unknown): AbortSignal;
  /** Makes a signal that is canceled with a `TimeoutError` after `milliseconds` milliseconds. */
  static timeout(milliseconds: number): AbortSignal;
  /** Makes a signal that is canceled when any of the given signals is canceled. */
  static any(signals: Iterable<AbortSignal>): AbortSignal;
}

/** Used to cancel work such as `fetch`. */
declare class AbortController {
  constructor();
  readonly signal: AbortSignal;
  /** Cancels `signal`. Without `reason`, it is an `AbortError`. */
  abort(reason?: unknown): void;
}

/** A set of HTTP headers. Names are not case-sensitive, and iteration goes in the order of the names. */
declare class Headers {
  constructor(init?: HeadersInit);
  append(name: string, value: string): void;
  delete(name: string): void;
  get(name: string): string | null;
  /** Returns the `Set-Cookie` header values as a list, without joining them. */
  getSetCookie(): string[];
  has(name: string): boolean;
  set(name: string, value: string): void;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  forEach(callback: (value: string, key: string, parent: Headers) => void, thisArg?: unknown): void;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}

/** An HTTP request. */
declare class Request {
  constructor(input: RequestInfo, init?: RequestInit);
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly redirect: RequestRedirect;
  readonly signal: AbortSignal;
  /** There is no streaming, so this is always `null`. */
  readonly body: null;
  readonly bodyUsed: boolean;
  text(): Promise<string>;
  json(): Promise<any>;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  clone(): Request;
}

/** An HTTP response. */
declare class Response {
  constructor(body?: BodyInit | null, init?: ResponseInit);
  readonly type: ResponseType;
  readonly url: string;
  readonly redirected: boolean;
  readonly status: number;
  /** `true` if the status code is 200 to 299. */
  readonly ok: boolean;
  readonly statusText: string;
  readonly headers: Headers;
  /** There is no streaming, so this is always `null`. */
  readonly body: null;
  readonly bodyUsed: boolean;
  text(): Promise<string>;
  json(): Promise<any>;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  clone(): Response;
  /** Makes a JSON response. */
  static json(data: unknown, init?: ResponseInit): Response;
  /** Makes a network error response. */
  static error(): Response;
}

/** An object for the query of an address (`?a=1&b=2`). */
declare class URLSearchParams {
  constructor(init?: string | URLSearchParams | string[][] | Record<string, string>);
  /** The number of pairs in it. */
  readonly size: number;
  append(name: string, value: string): void;
  /** With `value`, only removes pairs where both the name and the value match. */
  delete(name: string, value?: string): void;
  get(name: string): string | null;
  getAll(name: string): string[];
  /** With `value`, checks for a pair where both the name and the value match. */
  has(name: string, value?: string): boolean;
  set(name: string, value: string): void;
  /** Sorts by name. */
  sort(): void;
  toString(): string;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  forEach(callback: (value: string, key: string, parent: URLSearchParams) => void, thisArg?: unknown): void;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}

/** An object that reads and changes a web address in parts. */
declare class URL {
  constructor(url: string | URL, base?: string | URL);
  href: string;
  readonly origin: string;
  protocol: string;
  username: string;
  password: string;
  host: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  /** Directly linked with `search` both ways. */
  readonly searchParams: URLSearchParams;
  hash: string;
  toString(): string;
  toJSON(): string;
  /** Checks whether this is a valid address. */
  static canParse(url: string | URL, base?: string | URL): boolean;
  /** Returns a `URL` if the address is valid, or `null` if not. */
  static parse(url: string | URL, base?: string | URL): URL | null;
}

interface TextEncoderEncodeIntoResult {
  /** The number of UTF-16 code units read. */
  read: number;
  /** The number of UTF-8 bytes written. */
  written: number;
}

/** Turns text into UTF-8 bytes. */
declare class TextEncoder {
  readonly encoding: "utf-8";
  encode(input?: string): Uint8Array;
  encodeInto(source: string, destination: Uint8Array): TextEncoderEncodeIntoResult;
}

interface TextDecoderOptions {
  /** If `true`, throws a `TypeError` on invalid UTF-8 bytes. `false` by default. */
  fatal?: boolean;
  /** If `true`, a UTF-8 BOM at the start is not removed. `false` by default. */
  ignoreBOM?: boolean;
}

interface TextDecodeOptions {
  /** If `true`, assumes more parts follow and keeps the incomplete bytes at the end. */
  stream?: boolean;
}

/** Turns UTF-8 bytes into text. Only UTF-8 is supported. */
declare class TextDecoder {
  constructor(label?: string, options?: TextDecoderOptions);
  readonly encoding: "utf-8";
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
  decode(input?: BufferSource, options?: TextDecodeOptions): string;
}

/**
 * Sends an HTTP request. Needs the `http` permission.
 * The body sent and the body received can each be up to 5 MB. Up to 6 requests are sent at a time, and the rest wait in order.
 * If it fails, it rejects with a `TypeError` that says why.
 */
declare function fetch(input: RequestInfo, init?: FetchInit): Promise<Response>;

/** Decodes Base64 text into a Latin-1 string. */
declare function atob(data: string): string;

/** Turns a Latin-1 string into Base64 text. */
declare function btoa(data: string): string;
