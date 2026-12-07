import { Component, type ReactNode } from "react";

type Props = {
  label: string;
  children: ReactNode;
  resetKey?: string | number;
};

type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`FalconPerp ${this.props.label} failed:`, error);
  }

  componentDidUpdate(prevProps: Props) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex min-h-[120px] flex-col items-center justify-center gap-2 rounded-md border border-[#f6465d]/40 bg-[#f6465d]/5 p-4 text-center">
          <span className="text-sm font-semibold text-zinc-200">
            {this.props.label} hit a problem and was stopped, the rest of the page is fine.
          </span>
          <span className="max-w-xl text-xs text-zinc-500">
            {this.state.error.message || "Unknown error"}
          </span>
          <button
            onClick={() => this.setState({ error: null })}
            className="rounded-md bg-[#AB9FF2]/20 px-3 py-1 text-xs font-semibold text-[#AB9FF2]"
          >
            Retry {this.props.label}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
