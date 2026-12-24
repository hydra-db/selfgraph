import axios from "axios";

export const called = () => axios("/orders", { method: "post" });
export const configured = () => axios({ method: "delete", url: "/items/7" });
export const requested = () => axios.request({ "url": "https://users.internal/users/7", "method": "PATCH" });
export const defaulted = () => axios({ url: "/api/accounts/7" });
export const chosen = (method: string) => axios({ url: "/orders", method });
export const given = (axios: any) => axios.post("/orders");
export const based = () => axios.post("/orders", null, { baseURL: "/v2" });
export const basedConfig = (baseURL: string) => axios({ url: "/orders", method: "post", baseURL });
export const spread = (options: object) => axios({ url: "/orders", method: "post", ...options });
export const variable = (url: string) => axios({ url, method: "post" });
