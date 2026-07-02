'use strict';

const tabs = document.getElementById('tabs');

window.companion.onState((state) => {
  tabs.replaceChildren(
    ...state.providers.map((provider) => {
      const button = document.createElement('button');
      button.className = provider.id === state.activeId ? 'tab active' : 'tab';
      button.textContent = provider.name;
      button.addEventListener('click', () => window.companion.switchProvider(provider.id));
      return button;
    }),
  );
});
