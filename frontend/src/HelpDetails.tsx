import type { ReactNode } from 'react';

export default function HelpDetails({ title, children }: { title: string; children: ReactNode }) {
  return <details className="help-details"><summary>{title}</summary><div className="help-details-body">{children}</div></details>;
}
