import styles from './Pagination.module.css'

interface PaginationProps {
  currentPage: number
  totalPages: number
  onPageChange: (page: number) => void
}

export function Pagination ({ currentPage, totalPages, onPageChange }: PaginationProps) {
  if (totalPages <= 1) return null

  const windowStart = Math.min(Math.max(currentPage - 1, 2), Math.max(totalPages - 3, 2))
  const pages = totalPages <= 5
    ? Array.from({ length: totalPages }, (_, index) => index + 1)
    : [1, windowStart, windowStart + 1, windowStart + 2, totalPages]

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
        {pages.map((page, index) => (
          <li key={page}>
            {index > 0 && page - pages[index - 1] > 1 && (
              <span aria-hidden='true'>… </span>
            )}
            <button
              type='button'
              className={`${styles.button} ${page === currentPage ? styles.current : ''}`}
              aria-current={page === currentPage ? 'page' : undefined}
              onClick={() => onPageChange(page)}
            >
              {page}
            </button>
          </li>
        ))}
      </ol>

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
