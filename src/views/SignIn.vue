<template>
  <v-container class="welcome-layout">
    <v-row
      align="center"
      justify="center"
    >
      <v-col>
        <v-card
          class="mx-auto welcome-card"
          max-width="480"
          :loading="loading"
          variant="flat"
        >
          <v-alert
            v-if="GET_PLEX_AUTH_TOKEN && IS_USER_AUTHORIZED === false"
            class="welcome-status"
            variant="tonal"
            type="error"
          >
            You are not authorized to access this server
          </v-alert>

          <div class="welcome-heading">
            <img
              src="@/assets/images/logos/logo-long-light.png"
              alt="SyncLounge"
              class="welcome-logo"
            >
            <p class="eyebrow">
              WATCH TOGETHER
            </p>
            <h1 class="welcome-title">
              Movie night, together.
            </h1>
            <p class="welcome-description">
              Bring your Plex library and your favorite people. Sign in to start a watch party.
            </p>
          </div>

          <v-alert
            v-if="authSetupError"
            type="error"
            variant="tonal"
            class="welcome-status"
            role="alert"
          >
            {{ authSetupError }}
            <div class="mt-3">
              <v-btn
                :disabled="loading"
                @click="fetchInitialAuthCode"
              >
                Retry connection
              </v-btn>
            </div>
          </v-alert>

          <v-card-actions class="welcome-actions justify-center">
            <v-btn
              color="primary"
              size="x-large"
              variant="flat"
              class="welcome-primary"
              block
              :disabled="allowSignIn"
              :loading="loading"
              @click="signIn"
            >
              Continue with Plex
            </v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script>
import { mapActions, mapGetters, mapMutations } from 'vuex';

import getCookie from '@/utils/getcookie';
import parseSavedPlexAuthPin from '@/utils/plexAuthPin';

const PIN_STORAGE_KEY = 'plex_auth_pin';

export default {
  name: 'SignIn',

  data: () => ({
    loading: false,
    plexAuthResponse: null,
    authSetupError: null,
  }),

  computed: {
    ...mapGetters([
      'GET_CONFIG',
    ]),

    ...mapGetters('plex', [
      'GET_PLEX_AUTH_URL',
      'IS_USER_AUTHORIZED',
      'GET_PLEX_AUTH_TOKEN',
    ]),

    allowSignIn() {
      return this.loading || !this.plexAuthResponse
      || (!this.IS_USER_AUTHORIZED && !!this.GET_PLEX_AUTH_TOKEN);
    },
  },

  async created() {
    if (this.IS_USER_AUTHORIZED && this.GET_PLEX_AUTH_TOKEN) {
      this.redirect();
      return;
    }

    const cookieToken = getCookie('mpt');
    if (cookieToken) {
      await this.cookieAuth(cookieToken);
      return;
    }

    // Check if we're returning from a Plex auth redirect
    let savedPin;
    try { savedPin = sessionStorage.getItem(PIN_STORAGE_KEY); } catch { /* No readable saved PIN. */ }
    if (savedPin) {
      const parsedPin = parseSavedPlexAuthPin(savedPin);
      if (parsedPin) {
        await this.completeRedirectAuth(parsedPin);
        return;
      }
    }

    await this.fetchInitialAuthCode();
  },

  methods: {
    ...mapActions('plex', [
      'FETCH_PLEX_INIT_AUTH',
      'REQUEST_PLEX_AUTH_TOKEN',
      'FETCH_PLEX_DEVICES_IF_NEEDED',
      'FETCH_PLEX_USER',
    ]),

    ...mapActions('plexservers', [
      'FETCH_AND_SET_RANDOM_BACKGROUND_IMAGE',
    ]),

    ...mapMutations('plex', [
      'SET_PLEX_AUTH_TOKEN',
      'BEGIN_AUTHENTICATION',
      'END_AUTHENTICATION',
    ]),

    async fetchInitialAuthCode() {
      this.loading = true;
      this.authSetupError = null;
      try {
        this.plexAuthResponse = await this.FETCH_PLEX_INIT_AUTH();
      } catch {
        this.plexAuthResponse = null;
        this.authSetupError = 'Couldn’t connect to Plex. Check your connection and try again.';
      } finally {
        this.loading = false;
      }
    },

    getSafeRedirect(redirect) {
      if (typeof redirect !== 'string' || !redirect.startsWith('/') || redirect.startsWith('//')) {
        return '/';
      }

      const resolvedRedirect = this.$router.resolve(redirect);
      const requiresAuth = resolvedRedirect.matched
        .some((route) => route.meta.requiresAuth);

      return requiresAuth ? resolvedRedirect.fullPath : '/';
    },

    signIn() {
      if (!this.plexAuthResponse) return;

      // Save the PIN so we can retrieve the token after redirect
      try {
        sessionStorage.setItem(PIN_STORAGE_KEY, JSON.stringify({
          id: this.plexAuthResponse.id,
          redirect: this.getSafeRedirect(this.$route.query.redirect || '/'),
        }));
      } catch {
        this.authSetupError = 'Allow site storage in this browser to continue signing in with Plex.';
        return;
      }

      const forwardUrl = window.location.origin + this.$route.fullPath;
      const authUrl = this.GET_PLEX_AUTH_URL(this.plexAuthResponse.code, forwardUrl);

      // Navigate to Plex auth in the same window — Plex will redirect back
      window.location.href = authUrl;
    },

    async completeRedirectAuth(savedPin) {
      this.BEGIN_AUTHENTICATION();
      this.loading = true;

      try {
        await this.REQUEST_PLEX_AUTH_TOKEN({ id: savedPin.id });
        await this.FETCH_PLEX_DEVICES_IF_NEEDED();
        this.FETCH_AND_SET_RANDOM_BACKGROUND_IMAGE();
        await this.$router.push(this.getSafeRedirect(savedPin.redirect || '/'));
        sessionStorage.removeItem(PIN_STORAGE_KEY);
      } catch {
        // Keep the saved PIN until authentication succeeds so a reload can retry.
        await this.fetchInitialAuthCode();
      } finally {
        this.loading = false;
        this.END_AUTHENTICATION();
      }
    },

    async cookieAuth(token) {
      this.BEGIN_AUTHENTICATION();
      this.loading = true;
      this.SET_PLEX_AUTH_TOKEN(token);
      try {
        await this.FETCH_PLEX_USER();
        await this.redirect();
        await this.FETCH_PLEX_DEVICES_IF_NEEDED();
        this.FETCH_AND_SET_RANDOM_BACKGROUND_IMAGE();
      } catch (e) {
        console.error(e);
        this.SET_PLEX_AUTH_TOKEN(null);
        await this.fetchInitialAuthCode();
      } finally {
        this.loading = false;
        this.END_AUTHENTICATION();
      }
    },

    redirect() {
      return this.$router.push(this.getSafeRedirect(this.$route.query.redirect || '/'));
    },
  },
};
</script>
