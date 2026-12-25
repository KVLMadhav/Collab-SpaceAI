import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { diffSplice } from '@collab/shared';
import { CollabTextarea } from './collab/CollabText.jsx';

afterEach(cleanup);

/** One text box on a real Y.Text. `remote` edits it as another person would. */
function setup(initial) {
  const doc = new Y.Doc();
  const text = doc.getText('t');
  text.insert(0, initial);
  const binding = {
    readOnly: false,
    peers: [],
    current: () => text.toString(),
    anchor: (_, i) => Y.createRelativePositionFromTypeIndex(text, i),
    resolve: (_, a) => Y.createAbsolutePositionFromRelativePosition(a, doc)?.index ?? null,
    setCursor: vi.fn(),
    setText: (_, before, after) => {
      const d = diffSplice(before, after);
      if (!d) return;
      doc.transact(() => {
        text.delete(d.index, d.remove);
        text.insert(d.index, d.insert);
      });
    },
  };
  const subscribe = (f) => {
    text.observe(f);
    return () => text.unobserve(f);
  };
  function Box() {
    const value = useSyncExternalStore(subscribe, () => text.toString());
    return <CollabTextarea path={{ collection: 'blocks', itemId: 'b', field: 'text' }} value={value} binding={binding} aria-label="Box" />;
  }
  render(<Box />);
  const box = screen.getByLabelText('Box');
  act(() => box.focus());
  const select = (a, b = a) => box.setSelectionRange(a, b);
  select(initial.length);
  fireEvent.keyUp(box);
  return { box, select, text, remote: (index, s) => act(() => text.insert(index, s)) };
}

it('a remote edit between key down and key up does not undo the caret move', () => {
  const { box, select, text, remote } = setup('Budget stays at 10k');
  select(0); // the browser has handled Home; the key is still down, so no key up yet
  remote(19, ' for');
  expect([box.selectionStart, box.selectionEnd]).toEqual([0, 0]);
  fireEvent.keyUp(box);
  fireEvent.change(box, { target: { value: `N${box.value}` } });
  expect(text.toString()).toBe('NBudget stays at 10k for');
});

it('a remote edit during a mouse selection keeps the selection on the same characters', () => {
  const { box, select, remote } = setup('Budget stays at 10k');
  select(7, 12); // "stays", mouse button still down
  remote(0, 'Note: ');
  expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe('stays');
});

it('a caret that did not move still follows its characters through remote edits', () => {
  const { box, remote } = setup('Budget');
  remote(0, 'Note: ');
  remote(0, '> ');
  expect(box.selectionStart).toBe('> Note: Budget'.length);
});
