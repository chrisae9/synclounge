import 'vuetify/styles';
import '@/assets/css/material-icons.css';
import { createVuetify } from 'vuetify';
import { aliases, md } from 'vuetify/iconsets/md';

export default createVuetify({
  icons: {
    defaultSet: 'md',
    aliases,
    sets: { md },
  },
  theme: {
    defaultTheme: 'dark',
    themes: {
      dark: {
        colors: {
          background: '#000000',
          surface: '#0A0A0A',
          'surface-variant': '#141414',
          primary: '#e5a00d',
          'on-primary': '#17120a',
          'on-background': '#E0E0E0',
          'on-surface': '#E0E0E0',
        },
      },
    },
  },
});
