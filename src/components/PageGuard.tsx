import { Component, type ReactNode } from "react";

/**
 * Keeps a crash on one page from blanking the whole app: shows what broke and
 * a way back instead. Keyed by the page, so opening another page starts fresh.
 */
export class PageGuard extends Component<{ children: ReactNode; onBack?: () => void }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("Page crashed:", error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="stack" style={{ gap: 12, padding: 24, maxWidth: 560 }} role="alert">
        <b>Something went wrong on this page.</b>
        <span className="muted small">{error.message}</span>
        {this.props.onBack && (
          <button type="button" className="btn quiet" style={{ alignSelf: "flex-start" }} onClick={this.props.onBack}>
            Back
          </button>
        )}
      </div>
    );
  }
}
