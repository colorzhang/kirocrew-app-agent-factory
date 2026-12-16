// The part of Kiro Crew's App SDK this page uses. The host provides both modules at runtime (vite.config.ts keeps them
// out of the bundle); the declarations follow the host's own types (kiro_crew/static/dist/vendor/kirocrew-app-sdk.d.ts).
declare module '@kirocrew/app-sdk' {
  export interface AppApi {
    get<T = unknown>(path: string, init?: RequestInit): Promise<T>;
    post<T = unknown>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  }
  /** HTTP failures from AppApi; network errors keep their own types. */
  export interface AppApiError extends Error {
    readonly status: number;
    readonly body: string;
  }
  export interface AppInfo {
    name: string;
    version: string;
    active?: boolean;
  }
  export interface AppTheme {
    mode: 'dark' | 'light';
    accent: string;
    colorTheme: string;
  }
  export interface ChatLaunchOptions {
    agent?: string;
    message?: string;
    slotKey?: string;
    autoSend?: boolean;
  }
  export type AppWebOriginReason = 'loopback' | 'remote-front-door' | 'ipv6' | 'invalid-name';
  export interface AppWebOriginStatus {
    origin: string | null;
    reason: AppWebOriginReason;
  }
  export function useAppApi(): AppApi;
  export function useAppInfo(): AppInfo;
  export function useTheme(): AppTheme;
  export function useChatLauncher(): { openChat: (opts?: ChatLaunchOptions) => void };
  export function appWebOriginStatus(appName: string): AppWebOriginStatus;
  export function activeLocale(): string;
}

declare module '@kirocrew/app-sdk/ui' {
  import type { ButtonHTMLAttributes, ComponentPropsWithoutRef, JSX, ReactNode } from 'react';

  export function PageHeader(props: { title: ReactNode; subtitle?: string; actions?: ReactNode }): JSX.Element;
  export function Card(props: ComponentPropsWithoutRef<'div'>): JSX.Element;
  export function CardTitle(props: ComponentPropsWithoutRef<'h3'>): JSX.Element;
  export function Badge(props: { variant: 'ok' | 'err' | 'warn' | 'aim' | 'muted'; children: ReactNode; className?: string }): JSX.Element;
  export const Btn: (props: ButtonHTMLAttributes<HTMLButtonElement> & { danger?: boolean; primary?: boolean; busy?: boolean }) => JSX.Element;
}
