import 'shaka-player/dist/controls.css';
import '@/assets/css/style.css';
import '@/assets/css/player-menu.css';
import { createApp, h } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { VApp, VMain } from 'vuetify/components';
import store from '@/store';
import vuetify from '@/plugins/vuetify';
import PlexHome from '@/views/PlexHome.vue';
import WebPlayer from '@/views/WebPlayer.vue';

const query = new URLSearchParams(globalThis.location.search);
const server = new URL(query.get('socket'));
const role = query.get('role');
if (!import.meta.env.DEV || globalThis.location.hostname !== '127.0.0.1'
  || server.hostname !== '127.0.0.1' || !['host', 'guest'].includes(role)) throw new Error('Local test only');

store.commit('SET_CONFIGURATION', await (await fetch('/config.json')).json());
store.commit('plex/SET_ARE_DEVICES_CACHED', true);
store.commit('plex/SET_PLEX_USER', { username: role, thumb: '' });
const id = `${role}-plex`;
store.commit('plexservers/ADD_PLEX_SERVER', {
  clientIdentifier: id,
  name: `${role} library`,
  libraries: { 1: { size: 1 } },
  productVersion: '1.0 (fixture)',
  owned: true,
  chosenConnection: { uri: `${globalThis.location.origin}/${id}` },
});
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', name: 'PlexHome', component: PlexHome },
    { path: '/server/:machineIdentifier', name: 'PlexServer', component: PlexHome },
    { path: '/player', name: 'WebPlayer', component: WebPlayer },
  ],
});
await router.push({ name: 'PlexHome', query: { playback: 'unavailable' } });
store.watch((state) => state.navigateToPlayer, (navigate) => {
  if (navigate) {
    router.push({ name: 'WebPlayer' });
    store.commit('SET_NAVIGATE_TO_PLAYER', false);
  }
});
const playHost = async () => {
  const metadata = await store.dispatch('plexservers/FETCH_PLEX_METADATA', { machineIdentifier: id, ratingKey: '101' });
  await store.dispatch('plexclients/PLAY_MEDIA', {
    metadata, machineIdentifier: id, mediaIndex: 0, offset: 55000, userInitiated: true,
  });
};
createApp({
  render: () => h(VApp, null, () => h(VMain, null, () => [
    h('output', { id: 'members', hidden: true }, Object.keys(store.state.synclounge.users).length.toString()),
    h('output', { id: 'notice', hidden: true }, store.state.snackbarMessage.text),
    role === 'host' && h('button', { onClick: playHost }, 'Play local movie'),
    h(RouterView),
  ])),
}).use(store).use(router).use(vuetify)
  .mount('#app');
await store.dispatch('synclounge/SET_AND_CONNECT_AND_JOIN_ROOM', {
  server: server.origin, room: 'synthetic-party',
});
