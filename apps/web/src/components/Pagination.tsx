import { GAP, pageItems } from '../utils/pagination.ts'
import styles from './Pagination.module.css'

interface PaginationProps {
  currentPage: number
  totalPages: number
  onPageChange: (page: number) => void
}

// `← 1 … 42 [43] 44 … 412 →`, or `← Previous · Page 43 of 412 · Next →` on small screens
export function Pagination ({ currentPage, totalPages, onPageChange }: PaginationProps) {
  if (totalPages <= 1) return null

  return (
    <nav className={styles.pagination} aria-label='Pagination'>
      <button
        type='button'
        className={styles.button}
        disabled={currentPage === 1}
        onClick={() => onPageChange(currentPage - 1)}
      >
        ← Previous
      </button>

      <ol className={styles.pages}>
        {pageItems(currentPage, totalPages).map((item, index) => item === GAP
          ? <li key={`gap-${index}`} className={styles.gap} aria-hidden='true'>…</li>
          : (
            <li key={item}>
              <button
                type='button'
                className={`${styles.button} ${item === currentPage ? styles.current : ''}`}
                aria-label={`Page ${item}`}
                aria-current={item === currentPage ? 'page' : undefined}
                onClick={() => onPageChange(item)}
              >
                {item}
              </button>
            </li>
            ))}
      </ol>

      <p className={styles.status}>Page {currentPage} of {totalPages}</p>

      <button
        type='button'
        className={styles.button}
        disabled={currentPage === totalPages}
        onClick={() => onPageChange(currentPage + 1)}
      >
        Next →
      </button>
    </nav>
  )
}
