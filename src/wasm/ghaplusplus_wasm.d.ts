export default function init(options: {
  module_or_path: URL;
}): Promise<unknown>;

export class LogSource {
  constructor(url: string, backscroll: boolean, startedAtMs?: number);
  create_view(wrapColumns: number): LogView;
  fetch(): Promise<void>;
  fetch_previous(): Promise<void>;
  append_live(event: GitHubLiveLogEvent): boolean;
  free(): void;
}

export class LogView {
  private constructor();
  initialize_window(): RenderedLog;
  expand_to_source_start(): RenderedLog;
  render_current(): RenderedLog;
  set_wrap_columns(wrapColumns: number): RenderedLog;
  toggle_group(groupId: number): RenderedLog;
  free(): void;
}
