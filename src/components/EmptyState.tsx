import { useTranslation } from "react-i18next";
import logoMark from "../assets/logo.png";
import Icon from "./Icon";

interface Props {
  onAdd: () => void;
}

/** Empty list state (R2.5): brand mark, hint, add action, public-key note. */
export default function EmptyState({ onAdd }: Props) {
  const { t } = useTranslation();
  return (
    <div className="empty-state">
      <img src={logoMark} alt="" width={56} height={56} draggable={false} />
      <p className="empty-state__title">{t("list.empty")}</p>
      <button type="button" className="btn btn--primary" onClick={onAdd}>
        <Icon name="plus" size={14} />
        {t("header.add")}
      </button>
      <p className="empty-state__hint">{t("empty.pubkeyHint")}</p>
    </div>
  );
}
