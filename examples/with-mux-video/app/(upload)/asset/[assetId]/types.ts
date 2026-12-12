import type Mux from "@mux/ts";

export type Status = {
  status: Mux.Video.Assets.Asset["status"];
  errors: Mux.Video.Assets.Asset["errors"];
};
