import { useTranslation } from "react-i18next";
import logoMark from "../assets/logo.png";
import Icon from "./Icon";
import MoreMenu from "./MoreMenu";

interface Props {
  onExport: () => void;
  onImport: () => void;
  onOpenSettings: () => void;
  onAdd: () => void;
  /** Label for the primary add action; follows the current business page. */
  addLabel: string;
}

/** 54px app header: brand + more + settings + add (R2.1). */
export default function Header({
  onExport,
  onImport,
  onOpenSettings,
  onAdd,
  addLabel,
}: Props) {
  const { t } = useTranslation();
  return (
    <header className="app-header">
      <div className="app-header__brand">
        <img src={logoMark} alt="" width={27} height={27} draggable={false} />
        <span className="app-header__title">{t("app.title")}</span>
      </div>

      <div className="app-header__actions">
        <MoreMenu onExport={onExport} onImport={onImport} />

        <button
          type="button"
          className="icon-btn"
          onClick={onOpenSettings}
          aria-label={t("header.settings")}
          title={t("header.settings")}
        >
          <Icon name="settings" size={17} />
        </button>

        <button type="button" className="btn btn--primary" onClick={onAdd}>
          <Icon name="plus" size={17} />
          {addLabel}
        </button>
      </div>
    </header>
  );
}
