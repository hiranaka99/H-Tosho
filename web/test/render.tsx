import { afterEach } from "node:test";
import * as React from "react";
import { render, type RenderOptions } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  type QueryClientConfig,
} from "@tanstack/react-query";
import { MemoryRouter, type MemoryRouterProps } from "react-router";

const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

/** A test QueryClient that never retries and clears itself after each test. */
export function createTestQueryClient(config?: QueryClientConfig): QueryClient {
  const client = new QueryClient({
    ...config,
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
        ...config?.defaultOptions?.queries,
      },
      mutations: {
        gcTime: Infinity,
        ...config?.defaultOptions?.mutations,
      },
    },
  });
  clients.push(client);
  return client;
}

export function renderWithProviders(
  ui: React.ReactElement,
  {
    client = createTestQueryClient(),
    router,
    ...options
  }: RenderOptions & {
    client?: QueryClient;
    router?: boolean | MemoryRouterProps;
  } = {}
) {
  const content = router ? (
    <MemoryRouter {...(router === true ? {} : router)}>{ui}</MemoryRouter>
  ) : (
    ui
  );
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>{content}</QueryClientProvider>,
      options
    ),
  };
}
