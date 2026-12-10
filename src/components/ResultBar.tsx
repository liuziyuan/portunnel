import { useTranslation } from "react-i18next";

interface Props {
  count: number;
  onConnectAll: () => void;
  onDisconnectAll: () => void;
}

/** Filter result summary with actions scoped to the filtered set (R6.6). */
export default function ResultBar({ count, onConnectAll, onDisconnectAll }: Props) {
  const { t } = useTranslation();
  return (
    <div className="result-bar">
      <span className="result-bar__count">{t("result.count", { count })}</span>
      <div className="result-bar__actions">
        <button type="button" className="btn btn--sm btn--primary" onClick={onConnectAll}>
          {t("result.connectAll")}
        </button>
        <button type="button" className="btn btn--sm btn--ghost" onClick={onDisconnectAll}>
          {t("result.disconnectAll")}
        </button>
      </div>
    </div>
  );
}
