import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReaderControlStatus } from './connection';
import { QuietButton } from '../ui';

export function ReaderConsent({ status, canEnable, enable, takeControl }: {
  status: ReaderControlStatus;
  canEnable: boolean;
  enable: () => void;
  takeControl: () => void;
}) {
  const [modal, setModal] = useState<HTMLDialogElement | null>(null);
  useEffect(() => {
    if (status === 'hidden') return;
    const update = () => setModal(document.querySelector<HTMLDialogElement>('dialog[open]:modal'));
    const observer = new MutationObserver(update);
    observer.observe(document.body, { attributes: true, attributeFilter: ['open'], childList: true, subtree: true });
    update();
    return () => observer.disconnect();
  }, [status === 'hidden']);
  if (status === 'hidden') return null;
  const control = (
    <div className="reader-control" data-reader-control="">
      {status === 'armed' ? (
        <>
          <span role="status">Agent control is on</span>
          <QuietButton onClick={(event) => { if (event.nativeEvent.isTrusted) takeControl(); }}>Take control</QuietButton>
        </>
      ) : (
        <QuietButton onClick={(event) => { if (event.nativeEvent.isTrusted) enable(); }} disabled={!canEnable}>
          {status === 'enabling' ? 'Connecting agent…' : 'Allow agent control'}
        </QuietButton>
      )}
    </div>
  );
  return modal?.isConnected ? createPortal(control, modal) : control;
}
