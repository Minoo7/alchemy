/** A row in Settings > About that names the product and its relation to T3 Code. */

import { SettingsRow } from "../components/settings/settingsLayout";
import { alchemy } from "./runtime";

export const AlchemyAbout = () =>
  alchemy.app && (
    <SettingsRow data-alchemy-notice title={alchemy.app.name} description={alchemy.app.notice} />
  );
