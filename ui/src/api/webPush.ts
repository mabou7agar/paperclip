import type { CreateWebPushDevice, WebPushDevice, WebPushStatus, WebPushTestResult } from "@paperclipai/shared";
import { api } from "./client";

export const webPushApi = {
  status: () => api.get<WebPushStatus>("/web-push"),
  addDevice: (companyId: string, input: CreateWebPushDevice) =>
    api.post<WebPushDevice>(`/companies/${companyId}/web-push/devices`, input),
  removeDevice: (companyId: string, deviceId: string) =>
    api.delete<void>(`/companies/${companyId}/web-push/devices/${deviceId}`),
  testDevice: (companyId: string, deviceId: string) =>
    api.post<WebPushTestResult>(`/companies/${companyId}/web-push/devices/${deviceId}/test`, {}),
};
