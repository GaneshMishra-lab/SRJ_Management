import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keeps the development badge clear of the sidebar's account row. It is not shown in production.
  devIndicators: { position: "bottom-right" },
  // The shop PC with the printer opens the dev server over the home network. Without this Next
  // refuses it the dev websocket and no button on the page responds.
  allowedDevOrigins: ["192.168.0.*"],
};

export default nextConfig;
