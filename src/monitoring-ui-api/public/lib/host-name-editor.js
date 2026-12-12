// Rewrite only complete substitutions. Literals and partially typed tokens stay intact.
export function mapAttributeTokens(text, mapField) {
  return text.replace(/\$\{([a-z0-9_]+(?:\|[a-z0-9_]+)*)\}/gi, (_, path) =>
    '${' + path.split('|').map(field => mapField(field) ?? field).join('|') + '}');
}

// Only the current alternative belongs to the completion, not the whole pattern.
export function hostNameCompletion(value, cursor) {
  const match = /\$\{(?:[a-z0-9_]+\|)*([\p{L}0-9_]*)$/iu.exec(value.slice(0, cursor));
  if (!match) return null;
  const tail = /^([\p{L}0-9_]*)[|}]/u.exec(value.slice(cursor));
  return {
    start: cursor - match[1].length,
    end: cursor + (tail?.[1].length ?? 0),
    query: match[1].toLowerCase(),
    close: !tail
  };
}

export function bindAttributeEditor(input, attributes, list = document.getElementById(input.getAttribute('aria-controls'))) {
  let selected = -1;

  function close() {
    selected = -1;
    list.classList.add('hidden');
    list.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  function select(index) {
    list.children[selected]?.setAttribute('aria-selected', 'false');
    selected = index;
    const item = list.children[index];
    item.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView({ block: 'nearest' });
  }

  function suggest() {
    close();
    if (input.selectionStart !== input.selectionEnd || document.activeElement !== input) return;
    const token = hostNameCompletion(input.value, input.selectionStart);
    if (!token) return;
    for (const attribute of attributes()) {
      const name = attribute.name;
      const description = typeof attribute.description === 'string' ? attribute.description : '';
      if (!name.toLowerCase().includes(token.query) && !description.toLowerCase().includes(token.query)) continue;
      const length = input.value.length - (token.end - token.start) + name.length + Number(token.close);
      if (input.maxLength >= 0 && length > input.maxLength) continue;
      const item = document.createElement('div');
      item.id = list.id + '-' + list.childElementCount;
      item.setAttribute('role', 'option');
      item.dataset.name = name;
      item.textContent = name;
      if (description && description !== name) {
        const label = document.createElement('span');
        label.textContent = description;
        item.append(label);
      }
      list.append(item);
    }
    if (!list.childElementCount) return;
    list.classList.remove('hidden');
    const rect = input.getBoundingClientRect();
    list.classList.toggle('above', innerHeight - rect.bottom < list.offsetHeight && rect.top > list.offsetHeight);
    input.setAttribute('aria-expanded', 'true');
    list.scrollTop = 0;
    select(0);
  }

  function accept(item) {
    const token = hostNameCompletion(input.value, input.selectionStart);
    if (!token) return close();
    input.setRangeText(item.dataset.name + (token.close ? '}' : ''), token.start, token.end, 'end');
    if (input.value[input.selectionStart] === '}' && !token.close) {
      const afterBrace = input.selectionStart + 1;
      input.setSelectionRange(afterBrace, afterBrace);
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    close();
  }

  list.addEventListener('mousedown', event => event.preventDefault());
  list.addEventListener('click', event => {
    const item = event.target.closest('[role="option"]');
    if (item) accept(item);
  });
  input.addEventListener('blur', close);
  input.addEventListener('input', suggest);
  input.addEventListener('click', suggest);
  input.addEventListener('keyup', event => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) suggest();
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (selected < 0) suggest();
      else select((selected + (event.key === 'ArrowDown' ? 1 : -1) + list.childElementCount) % list.childElementCount);
      if (selected >= 0) event.preventDefault();
    } else if (selected >= 0 && ['Enter', 'Tab', 'Escape'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Escape') close();
      else accept(list.children[selected]);
    }
  });
}
