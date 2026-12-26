/** Ortak yaylar. Taşma (bounce) yok: kullanıcı fırlatmadığı şeyin zıplamasını beklemez. */
export const spring = { type: 'spring', bounce: 0, duration: 0.35 } as const;
export const springFast = { type: 'spring', bounce: 0, duration: 0.25 } as const;

/** Açılır menü: açıldığı düğmeden büyür, aynı yere küçülür (transform-origin stilde). */
export const popIn = {
  initial: { opacity: 0, scale: 0.9 },
  animate: { opacity: 1, scale: 1 },
  exit: { opacity: 0, scale: 0.94, transition: { duration: 0.12 } },
  transition: springFast,
} as const;
