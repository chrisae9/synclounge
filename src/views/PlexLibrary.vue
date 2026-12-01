<template>
  <v-alert
    v-if="!library"
    type="info"
    variant="tonal"
    class="recovery-panel"
    title="This Plex library is unavailable"
  >
    Return to your libraries to see what your Plex account can access.
    <div class="mt-3">
      <v-btn :to="linkWithRoom({ name: 'PlexHome' })">
        Browse libraries
      </v-btn>
    </div>
  </v-alert>
  <v-container
    v-else
    :style="containerStyle"
    fluid
  >
    <v-row
      v-if="!IS_LIBRARY_LIST_VIEW"
      no-gutters
      align="center"
      class="mb-2 px-1"
    >
      <v-col cols="auto">
        <v-select
          v-model="gridSort"
          label="Sort by"
          density="compact"
          hide-details
          variant="outlined"
          :items="sortOptions[library.type] || sortOptions.movie"
          item-title="title"
          item-value="value"
          style="min-width: 160px;"
        />
      </v-col>

      <v-col
        cols="auto"
        class="ml-2"
      >
        <v-btn
          :icon="gridSortDesc ? 'arrow_downward' : 'arrow_upward'"
          :aria-label="gridSortDesc ? 'Sort ascending' : 'Sort descending'"
          :title="gridSortDesc ? 'Sort ascending' : 'Sort descending'"
          size="small"
          variant="text"
          @click="gridSortDesc = !gridSortDesc"
        />
      </v-col>

      <v-spacer />

      <v-col
        cols="auto"
        class="d-none d-sm-block"
      >
        <div class="d-flex align-center flex-wrap">
          <v-btn
            size="x-small"
            variant="text"
            :color="!activeFirstCharacter ? 'primary' : undefined"
            class="letter-btn"
            @click="setFirstCharacter(null)"
          >
            All
          </v-btn>

          <v-btn
            size="x-small"
            variant="text"
            :color="activeFirstCharacter === '#' ? 'primary' : undefined"
            class="letter-btn"
            @click="setFirstCharacter('#')"
          >
            #
          </v-btn>

          <v-btn
            v-for="letter in alphabet"
            :key="letter"
            size="x-small"
            variant="text"
            :color="activeFirstCharacter === letter ? 'primary' : undefined"
            class="letter-btn"
            @click="setFirstCharacter(letter)"
          >
            {{ letter }}
          </v-btn>
        </div>
      </v-col>
    </v-row>

    <v-alert
      v-if="loadError"
      type="error"
      variant="tonal"
      class="recovery-panel"
      title="Couldn’t load this library"
    >
      Your loaded items are still available. Check the Plex server connection and try again.
      <div class="mt-3">
        <v-btn

          :disabled="!!childrenAbortController"
          @click="fetchMoreContent"
        >
          Retry
        </v-btn>
      </div>
    </v-alert>
    <v-alert
      v-else-if="stopNewContent && !contents.length && !childrenAbortController"
      type="info"
      variant="tonal"
      class="recovery-panel"
      :title="activeFirstCharacter ? 'No matches' : 'This library is empty'"
    >
      {{ activeFirstCharacter ? 'No titles match this letter filter.'
        : 'There are no titles available in this library.' }}
      <div class="mt-3">
        <v-btn
          v-if="activeFirstCharacter"

          @click="setFirstCharacter(null)"
        >
          Clear filters
        </v-btn>
      </div>
    </v-alert>

    <v-row
      v-if="IS_LIBRARY_LIST_VIEW"
      no-gutters
      class="ma-n3"
    >
      <v-col>
        <v-data-table
          v-model:sort-by="sortByArray"
          v-model:items-per-page="itemsPerPage"
          fixed-header
          :headers="headers[library.type]"
          :items="contents"
          :server-items-length="totalItems"
          :loading="childrenAbortController != null"
          item-value="ratingKey"
          :must-sort="true"
          style="cursor: pointer;"
          @click:row="onRowClick"
        >
          <template #[`item.duration`]="{ item }">
            {{ getDuration(item.duration) }}
          </template>

          <template #[`item.viewedLeafCount`]="{ item }">
            {{ item.leafCount - item.viewedLeafCount }} unplayed
          </template>

          <template #[`item.viewOffset`]="{ item }">
            <span v-if="item.viewOffset">
              {{ getDuration(item.duration - item.viewOffset) }} left
            </span>

            <v-chip
              v-else
              color="primary"
              pill
              class="pa-2"
              style="height: auto;"
            />
          </template>

          <template #bottom />
        </v-data-table>
      </v-col>
    </v-row>

    <v-row
      v-else
      class="px-1"
    >
      <v-col
        v-for="content in contents"
        :key="content.ratingKey"
        cols="4"
        sm="3"
        md="2"
        lg="2"
        xl="1"
        class="pa-2"
      >
        <PlexThumbnail
          :content="content"
          type="thumb"
          cols="4"
          sm="3"
          md="2"
          lg="2"
          xl="1"
        />
      </v-col>

      <template v-if="childrenAbortController">
        <v-col
          v-for="n in 6"
          :key="`skeleton-${n}`"
          cols="4"
          sm="3"
          md="2"
          lg="2"
          xl="1"
          class="pa-2"
        >
          <v-skeleton-loader
            type="image, text"
            rounded="lg"
          />
        </v-col>
      </template>
    </v-row>

    <v-row
      v-if="!stopNewContent && !loadError"
      v-intersect="onIntersect"
      justify="center"
      class="py-4"
    >
      <v-progress-circular
        v-if="childrenAbortController"
        indeterminate
        color="primary"
      />
    </v-row>
  </v-container>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import { mapActions, mapGetters, mapMutations } from 'vuex';
import { intervalToDuration } from 'date-fns';
import contentLink from '@/mixins/contentlink';
import linkWithRoom from '@/mixins/linkwithroom';

export default {
  name: 'PlexLibrary',

  components: {
    PlexThumbnail: defineAsyncComponent(() => import('@/components/PlexThumbnail.vue')),
  },

  mixins: [
    contentLink, linkWithRoom,
  ],

  props: {
    machineIdentifier: {
      type: String,
      required: true,
    },

    sectionId: {
      type: [String, Number],
      required: true,
    },
  },

  data: () => ({
    batchSize: 50,
    stopNewContent: false,
    loadError: false,
    contents: [],
    itemsPerPage: 0,
    sortByArray: [],
    backgroundAbortController: null,
    childrenAbortController: null,
    gridSort: 'titleSort',
    gridSortDesc: false,
    activeFirstCharacter: null,
    alphabet: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''),

    sortOptions: {
      movie: [
        { title: 'Title', value: 'titleSort' },
        { title: 'Year', value: 'year' },
        { title: 'Date Added', value: 'addedAt' },
        { title: 'Rating', value: 'rating' },
        { title: 'Duration', value: 'duration' },
      ],

      show: [
        { title: 'Title', value: 'titleSort' },
        { title: 'Year', value: 'year' },
        { title: 'Date Added', value: 'addedAt' },
        { title: 'Rating', value: 'rating' },
        { title: 'Unplayed', value: 'unviewedLeafCount' },
      ],
    },

    headers: {
      show: [
        { title: 'Title', key: 'title' },
        { title: 'Year', key: 'year' },
        { title: 'Unplayed', key: 'viewedLeafCount' },
      ],

      movie: [
        { title: 'Title', key: 'title' },
        { title: 'Year', key: 'year' },
        { title: 'Duration', key: 'duration' },
        { title: 'Progress', key: 'viewOffset' },
      ],
    },
  }),

  computed: {
    ...mapGetters('plexservers', [
      'GET_MEDIA_IMAGE_URL',
      'GET_PLEX_SERVER',
      'GET_SERVER_LIBRARY_SIZE',
    ]),

    ...mapGetters([
      'IS_LIBRARY_LIST_VIEW',
    ]),

    // This exists so we can watch if either of these change
    combinedKey() {
      return {
        machineIdentifier: this.machineIdentifier,
        sectionId: this.sectionId,
        library: this.library,
      };
    },

    // This exists so we can watch if the sort changes
    combinedSortKey() {
      return {
        sortByArray: this.sortByArray,
        gridSort: this.gridSort,
        gridSortDesc: this.gridSortDesc,
        activeFirstCharacter: this.activeFirstCharacter,
      };
    },

    containerStyle() {
      return this.IS_LIBRARY_LIST_VIEW
        ? {
          'max-width': 'none',
          padding: 0,
        }
        : null;
    },

    sortParam() {
      if (this.IS_LIBRARY_LIST_VIEW) {
        if (this.sortByArray.length > 0) {
          const sortField = this.sortByArray[0].key === 'viewedLeafCount'
            ? 'unviewedLeafCount'
            : this.sortByArray[0].key;
          const isDesc = this.sortByArray[0].order === 'desc';
          return `${sortField}${isDesc ? ':desc' : ''}`;
        }
        return '';
      }

      return `${this.gridSort}${this.gridSortDesc ? ':desc' : ''}`;
    },

    library() {
      return this.GET_PLEX_SERVER(this.machineIdentifier)
        ?.libraries?.[this.sectionId];
    },

    totalItems() {
      return this.GET_SERVER_LIBRARY_SIZE({
        machineIdentifier: this.machineIdentifier,
        sectionId: this.sectionId,
      });
    },
  },

  watch: {
    combinedKey: {
      handler() {
        this.abortChildrenRequests();
        this.loadError = false;
        this.stopNewContent = false;
        this.contents = [];
        this.itemsPerPage = 0;
        this.activeFirstCharacter = null;
        this.gridSort = 'titleSort';
        this.gridSortDesc = false;
        this.setupCrumbs();
        this.abortBackgroundRequests();
        return this.library && this.fetchRandomBackground();
      },
      immediate: true,
    },

    combinedSortKey: {
      handler() {
        return this.onSortChange();
      },
      deep: true,
    },

    IS_LIBRARY_LIST_VIEW() {
      this.loadError = false;
      this.stopNewContent = false;
      this.contents = [];
      this.itemsPerPage = 0;
      this.sortByArray = [];
      this.gridSort = 'titleSort';
      this.gridSortDesc = false;
      this.activeFirstCharacter = null;
      this.abortChildrenRequests();
    },
  },

  beforeUnmount() {
    this.abortBackgroundRequests();
    this.abortChildrenRequests();
  },

  methods: {
    ...mapActions('plexservers', [
      'FETCH_LIBRARY_CONTENTS',
      'FETCH_AND_SET_RANDOM_BACKGROUND_IMAGE',
    ]),

    ...mapMutations([
      'SET_ACTIVE_METADATA',
    ]),

    getDuration(end) {
      const duration = intervalToDuration({ start: 0, end });

      const hourPart = duration.hours > 0
        ? `${duration.hours} hr`
        : null;

      const minutePart = duration.minutes > 0
        ? `${duration.minutes} min`
        : null;

      const parts = [
        hourPart,
        minutePart,
      ];

      return parts.filter((part) => part).join(' ');
    },

    setupCrumbs() {
      this.SET_ACTIVE_METADATA({
        machineIdentifier: this.machineIdentifier,
        librarySectionID: this.sectionId,
        librarySectionTitle: this.library?.title,
      });
    },

    async onIntersect(isIntersecting) {
      if (isIntersecting && !this.childrenAbortController) {
        await this.fetchMoreContent();
      }
    },

    onRowClick(event, { item }) {
      this.$router.push(this.contentLink(item));
    },

    setFirstCharacter(char) {
      this.activeFirstCharacter = char;
    },

    abortBackgroundRequests() {
      if (this.backgroundAbortController) {
        // Cancel outstanding request
        this.backgroundAbortController.abort();
        this.backgroundAbortController = null;
      }
    },

    abortChildrenRequests() {
      if (this.childrenAbortController) {
        // Cancel outstanding request
        this.childrenAbortController.abort();
        this.childrenAbortController = null;
      }
    },

    async onSortChange() {
      this.loadError = false;
      this.abortChildrenRequests();

      this.stopNewContent = false;
      // Reset items
      this.contents = [];
      this.itemsPerPage = 0;
      await this.fetchMoreContent();
    },

    async fetchMoreContentCriticalSection(signal) {
      const results = await this.FETCH_LIBRARY_CONTENTS({
        machineIdentifier: this.machineIdentifier,
        sectionId: this.sectionId,
        start: this.itemsPerPage,
        size: this.batchSize,
        sort: this.sortParam,
        firstCharacter: this.activeFirstCharacter,
        signal,
      });

      if (signal.aborted) return;
      results.forEach((result) => {
        this.contents.push(result);
      });

      this.itemsPerPage += results.length;

      if (results.length < this.batchSize) {
        this.stopNewContent = true;
      }
    },

    async fetchMoreContent() {
      this.abortChildrenRequests();

      if (this.stopNewContent || !this.library) {
        return;
      }

      this.loadError = false;
      const controller = markRaw(new AbortController());
      this.childrenAbortController = controller;

      try {
        await this.fetchMoreContentCriticalSection(controller.signal);
      } catch (e) {
        if (!controller.signal.aborted) {
          this.loadError = true;
        }
      } finally {
        if (this.childrenAbortController === controller) {
          this.childrenAbortController = null;
        }
      }
    },

    async fetchRandomBackgroundCriticalSection(signal) {
      await this.FETCH_AND_SET_RANDOM_BACKGROUND_IMAGE({
        machineIdentifier: this.machineIdentifier,
        sectionId: this.sectionId,
        signal,
      });
    },

    async fetchRandomBackground() {
      this.abortBackgroundRequests();

      const controller = markRaw(new AbortController());
      this.backgroundAbortController = controller;

      try {
        await this.fetchRandomBackgroundCriticalSection(controller.signal);
        this.backgroundAbortController = null;
      } catch (e) {
        if (!controller.signal.aborted) {
          throw e;
        }
      }
    },
  },
};
</script>

<style scoped>
.v-data-table--fixed-header :deep(> .v-data-table__wrapper > table > thead > tr > th) {
  top: -12px;
}

.v-data-table :deep(.v-data-table__wrapper) {
  overflow: unset;
}

.letter-btn {
  min-width: 28px !important;
  padding: 0 2px !important;
}
</style>
