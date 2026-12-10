import { useTranslation } from "react-i18next";
import logoMark from "../assets/logo.png";
import Icon from "./Icon";
import MoreMenu from "./MoreMenu";

interface Props {
  onReconnectAll: () => void;
  onExport: () => void;
  onImport: () => void;
  onOpenSettings: () => void;
  onAdd: () => void;
}

/** 54px app header: brand + reconnect all + more + settings + add (R2.1). */
export default function Header({
  onReconnectAll,
  onExport,
  onImport,
  onOpenSettings,
  onAdd,
}: Props) {
  const { t } = useTranslation();
  return (
    <header className="app-header">
      <div className="app-header__brand">
        <img src={logoMark} alt="" width={24} height={24} draggable={false} />
        <span className="app-header__title">{t("app.title")}</span>
        <span className="app-header__tagline">{t("app.tagline")}</span>
      </div>

      <div className="app-header__actions">
        <button
          type="button"
          className="icon-btn"
          onClick={onReconnectAll}
          aria-label={t("header.reconnectAll")}
          title={t("header.reconnectAll")}
        >
          <Icon name="reconnect" size={16} />
        </button>

        <MoreMenu onExport={onExport} onImport={onImport} />

        <button
          type="button"
          className="icon-btn"
          onClick={onOpenSettings}
          aria-label={t("header.settings")}
          title={t("header.settings")}
        >
          <Icon name="settings" size={16} />
        </button>

        <button type="button" className="btn btn--primary" onClick={onAdd}>
          <Icon name="plus" size={14} />
          {t("header.add")}
        </button>
      </div>
    </header>
  );
}
