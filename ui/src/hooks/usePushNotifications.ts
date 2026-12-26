import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WebPushDevice } from "@paperclipai/shared";
import { webPushApi } from "@/api/webPush";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import {
  currentSubscription,
  endpointFingerprint,
  NotificationsBlockedError,
  pushSupport,
  rememberNotificationsOwner,
  stopNotificationsOnThisDevice,
  subscribeThisDevice,
} from "@/lib/push-notifications";
import { queryKeys } from "@/lib/queryKeys";

export type PushDeviceState =
  | "loading"
  /** The device list could not be read. */
  | "unknown"
  /** This Paperclip has no notification keys. */
  | "server_off"
  | "unsupported"
  | "install_first"
  | "blocked"
  | "off"
  | "on";

/** Notifications for the signed-in person: this device's state and the list of devices. */
export function usePushNotifications(companyId: string | null | undefined) {
  const queryClient = useQueryClient();
  const { userId } = useCoordinatorWorkspaceEnabled();
  const queryKey = queryKeys.webPush(userId);
  const status = useQuery({ queryKey, queryFn: webPushApi.status, enabled: !!userId, staleTime: 60_000 });
  // `undefined` until the browser has answered.
  const [fingerprint, setFingerprint] = useState<string | null | undefined>(undefined);

  const readThisDevice = useCallback(async () => {
    const subscription = await currentSubscription().catch(() => null);
    setFingerprint(subscription ? await endpointFingerprint(subscription.endpoint) : null);
  }, []);
  useEffect(() => {
    void readThisDevice().catch(() => setFingerprint(null));
  }, [readThisDevice]);

  const support = pushSupport();
  const devices = status.data?.devices ?? [];
  const thisDevice = fingerprint ? devices.find((device) => device.fingerprint === fingerprint) ?? null : null;

  const turnOn = useMutation({
    mutationFn: async () => {
      const publicKey = status.data?.publicKey;
      if (!companyId || !userId || !publicKey) throw new Error("Notifications are not ready yet.");
      const input = await subscribeThisDevice(publicKey);
      const device = await webPushApi.addDevice(companyId, input);
      rememberNotificationsOwner(userId);
      return device;
    },
    onSettled: async () => {
      await readThisDevice();
      await queryClient.invalidateQueries({ queryKey });
    },
  });

  const remove = useMutation({
    mutationFn: async (device: WebPushDevice) => {
      await webPushApi.removeDevice(companyId!, device.id);
      if (device.fingerprint === fingerprint) await stopNotificationsOnThisDevice();
    },
    onSettled: async () => {
      await readThisDevice();
      await queryClient.invalidateQueries({ queryKey });
    },
  });

  const test = useMutation({
    mutationFn: (device: WebPushDevice) => webPushApi.testDevice(companyId!, device.id),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  return {
    state: deviceState({
      loaded: status.data !== undefined && fingerprint !== undefined,
      failed: status.isError,
      enabled: status.data?.enabled === true,
      support,
      blocked: turnOn.error instanceof NotificationsBlockedError
        || (typeof Notification !== "undefined" && Notification.permission === "denied"),
      registered: thisDevice !== null,
    }),
    devices,
    thisDevice,
    status,
    turnOn,
    remove,
    test,
  };
}

export function deviceState(input: {
  loaded: boolean;
  failed: boolean;
  enabled: boolean;
  support: ReturnType<typeof pushSupport>;
  blocked: boolean;
  registered: boolean;
}): PushDeviceState {
  if (!input.loaded) return input.failed ? "unknown" : "loading";
  if (!input.enabled) return "server_off";
  if (input.support !== "available") return input.support;
  if (input.blocked) return "blocked";
  return input.registered ? "on" : "off";
}
