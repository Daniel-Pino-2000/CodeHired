// A filter with several values, as the URL holds it: "react,node" ('' for none)

export const splitList = (value: string) => [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))]

export const joinList = (values: string[]) => values.join(',')

// The list without one value
export const withoutValue = (value: string, removed: string) => joinList(splitList(value).filter((item) => item !== removed))
